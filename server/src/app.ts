import type { DatabaseSync } from "node:sqlite";
import { randomBytes, randomInt } from "node:crypto";
import { tx } from "./db.ts";
import {
  settle,
  getCall,
  MINUTE_MS,
  PRICE_PER_MINUTE,
  type CallRow,
} from "./billing.ts";

export type Res = { status: number; body: unknown };
export type Opts = { now?: () => number; devMode?: boolean };

const OTP_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const MAX_TOPUP = 1000;

class HttpError extends Error {
  status: number;
  extra: object;
  constructor(status: number, message: string, extra: object = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function createApp(db: DatabaseSync, opts: Opts = {}) {
  const now = opts.now ?? Date.now;
  const devMode = opts.devMode ?? process.env.NODE_ENV !== "production";

  const balanceOf = (userId: number) =>
    (
      db.prepare("SELECT balance FROM users WHERE id=?").get(userId) as {
        balance: number;
      }
    ).balance;

  function view(c: CallRow, t: number) {
    const endMs = c.ended_at ?? t;
    const elapsed = Math.max(0, Math.floor((endMs - c.started_at) / 1000));
    const balance = balanceOf(c.caller_id);
    const active = c.status === "active";
    const paidUntil = c.started_at + c.billed_minutes * MINUTE_MS;
    const listener = db
      .prepare("SELECT id, name FROM listeners WHERE id=?")
      .get(c.listener_id);
    return {
      id: c.id,
      status: c.status,
      listener,
      started_at: new Date(c.started_at).toISOString(),
      elapsed_seconds: elapsed,
      billed_minutes: c.billed_minutes,
      charged: c.billed_minutes * PRICE_PER_MINUTE,
      balance,
      remaining_seconds: active
        ? Math.max(0, Math.ceil((paidUntil - t) / 1000)) + balance * 60
        : 0,
      ended_reason: c.ended_reason,
    };
  }

  function auth(token: string | undefined): number {
    const row = token
      ? (db.prepare("SELECT user_id FROM sessions WHERE token=?").get(token) as
          | { user_id: number }
          | undefined)
      : undefined;
    if (!row) throw new HttpError(401, "unauthorized");
    return row.user_id;
  }

  function ownedCall(userId: number, idStr: string): CallRow {
    const c = getCall(db, Number(idStr));
    if (!c || c.caller_id !== userId)
      throw new HttpError(404, "call_not_found");
    return c;
  }

  const phoneOk = (p: unknown): p is string =>
    typeof p === "string" && /^\+\d{10,15}$/.test(p);

  async function route(
    method: string,
    path: string,
    body: any,
    token?: string,
  ): Promise<Res> {
    const t = now();

    if (method === "POST" && path === "/auth/otp/request") {
      if (!phoneOk(body?.phone)) throw new HttpError(400, "invalid_phone");
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      db.prepare(
        "INSERT INTO otps (phone, code, expires_at, attempts) VALUES (?,?,?,0) " +
          "ON CONFLICT(phone) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, attempts=0",
      ).run(body.phone, code, t + OTP_TTL_MS);
      console.log(`[mock-sms] OTP for ${body.phone}: ${code}`);
      return {
        status: 200,
        body: {
          ok: true,
          expires_in_seconds: OTP_TTL_MS / 1000,
          ...(devMode ? { dev_code: code } : {}),
        },
      };
    }

    if (method === "POST" && path === "/auth/otp/verify") {
      if (!phoneOk(body?.phone) || typeof body?.code !== "string")
        throw new HttpError(400, "invalid_request");
      const otp = db
        .prepare("SELECT * FROM otps WHERE phone=?")
        .get(body.phone) as
        | { code: string; expires_at: number; attempts: number }
        | undefined;
      if (!otp || otp.expires_at < t)
        throw new HttpError(401, "otp_expired_or_missing");
      if (otp.attempts >= OTP_MAX_ATTEMPTS)
        throw new HttpError(429, "too_many_attempts");
      if (otp.code !== body.code) {
        db.prepare("UPDATE otps SET attempts = attempts + 1 WHERE phone=?").run(
          body.phone,
        );
        throw new HttpError(401, "otp_invalid");
      }
      const out = tx(db, () => {
        db.prepare("DELETE FROM otps WHERE phone=?").run(body.phone);
        db.prepare(
          "INSERT OR IGNORE INTO users (phone, balance) VALUES (?, 0)",
        ).run(body.phone);
        const u = db
          .prepare("SELECT id FROM users WHERE phone=?")
          .get(body.phone) as { id: number };
        const tok = randomBytes(24).toString("hex");
        db.prepare("INSERT INTO sessions (token, user_id) VALUES (?,?)").run(
          tok,
          u.id,
        );
        return { token: tok, balance: balanceOf(u.id) };
      });
      return { status: 200, body: out };
    }

    const userId = auth(token);

    if (method === "GET" && path === "/wallet") {
      return {
        status: 200,
        body: { balance: balanceOf(userId), currency: "INR" },
      };
    }

    if (method === "POST" && path === "/wallet/topups") {
      const amount = body?.amount;
      if (!Number.isInteger(amount) || amount < 1 || amount > MAX_TOPUP)
        throw new HttpError(400, "invalid_amount", { max: MAX_TOPUP });
      const balance = tx(db, () => {
        db.prepare("UPDATE users SET balance = balance + ? WHERE id=?").run(
          amount,
          userId,
        );
        db.prepare(
          "INSERT INTO txns (user_id, amount, kind, created_at) VALUES (?,?,?,?)",
        ).run(userId, amount, "topup", t);
        return balanceOf(userId);
      });
      return { status: 200, body: { balance } };
    }

    if (method === "GET" && path === "/listeners") {
      return {
        status: 200,
        body: { listeners: db.prepare("SELECT id, name FROM listeners").all() },
      };
    }

    if (method === "POST" && path === "/calls") {
      const listenerId = body?.listener_id;
      if (!Number.isInteger(listenerId))
        throw new HttpError(400, "invalid_listener_id");
      if (!db.prepare("SELECT 1 FROM listeners WHERE id=?").get(listenerId))
        throw new HttpError(404, "listener_not_found");

      return tx(db, () => {
        const existing = db
          .prepare("SELECT id FROM calls WHERE caller_id=? AND status='active'")
          .get(userId) as { id: number } | undefined;
        if (existing) {
          const c = settle(db, existing.id, t);
          if (c.status === "active") return { status: 200, body: view(c, t) };
        }
        if (balanceOf(userId) < PRICE_PER_MINUTE)
          throw new HttpError(402, "insufficient_balance", {
            balance: balanceOf(userId),
          });
        const info = db
          .prepare(
            "INSERT INTO calls (caller_id, listener_id, status, started_at, last_heartbeat_at) VALUES (?,?,'active',?,?)",
          )
          .run(userId, listenerId, t, t);
        const c = settle(db, Number(info.lastInsertRowid), t);
        return { status: 201, body: view(c, t) };
      });
    }

    const m = path.match(/^\/calls\/(\d+)(?:\/(heartbeat|end))?$/);
    if (m) {
      const [, idStr, action] = m;
      const owned = ownedCall(userId, idStr);

      if (method === "GET" && !action) {
        return {
          status: 200,
          body: tx(db, () => view(settle(db, owned.id, t), t)),
        };
      }

      if (method === "POST" && action === "heartbeat") {

        return {
          status: 200,
          body: tx(db, () => {
            let c = settle(db, owned.id, t);
            if (c.status === "active") {
              db.prepare("UPDATE calls SET last_heartbeat_at=? WHERE id=?").run(
                t,
                c.id,
              );
              c = getCall(db, c.id)!;
            }
            return view(c, t);
          }),
        };
      }

      if (method === "POST" && action === "end") {
        return {
          status: 200,
          body: tx(db, () => {
            let c = settle(db, owned.id, t);
            if (c.status === "active") {
              db.prepare(
                "UPDATE calls SET status='ended', ended_at=?, ended_reason='user' WHERE id=?",
              ).run(t, c.id);
              c = getCall(db, c.id)!;
            }
            return view(c, t);
          }),
        };
      }
    }

    throw new HttpError(404, "not_found");
  }

  return async function handle(
    method: string,
    path: string,
    body: unknown,
    token?: string,
  ): Promise<Res> {
    try {
      return await route(method, path, body, token);
    } catch (e) {
      if (e instanceof HttpError)
        return { status: e.status, body: { error: e.message, ...e.extra } };
      console.error(e);
      return { status: 500, body: { error: "internal_error" } };
    }
  };
}
