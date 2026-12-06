import type { DatabaseSync } from "node:sqlite";
import { randomBytes, randomInt } from "node:crypto";
import { inTransaction } from "./db.ts";
import {
  settleCall,
  getCall,
  MINUTE_MS,
  PRICE_PER_MINUTE,
  type CallRow,
} from "./billing.ts";

export type RouteResult = { status: number; body: unknown };
export type AppOptions = { now?: () => number; devMode?: boolean };
type RequestBody = Record<string, unknown>;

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

export function createApp(db: DatabaseSync, options: AppOptions = {}) {
  const now = options.now ?? Date.now;
  const devMode = options.devMode ?? process.env.NODE_ENV !== "production";

  const balanceFor = (userId: number) =>
    (
      db.prepare("SELECT balance FROM users WHERE id=?").get(userId) as {
        balance: number;
      }
    ).balance;

  function callView(call: CallRow, timestamp: number) {
    const endTime = call.ended_at ?? timestamp;
    const elapsed = Math.max(0, Math.floor((endTime - call.started_at) / 1000));
    const balance = balanceFor(call.caller_id);
    const paidUntil = call.started_at + call.billed_minutes * MINUTE_MS;
    const listener = db
      .prepare("SELECT id, name FROM listeners WHERE id=?")
      .get(call.listener_id);
    return {
      id: call.id,
      status: call.status,
      listener,
      started_at: new Date(call.started_at).toISOString(),
      elapsed_seconds: elapsed,
      billed_minutes: call.billed_minutes,
      charged: call.billed_minutes * PRICE_PER_MINUTE,
      balance,
      remaining_seconds: call.status === "active"
        ? Math.max(0, Math.ceil((paidUntil - timestamp) / 1000)) + balance * 60
        : 0,
      ended_reason: call.ended_reason,
    };
  }

  function requireUser(sessionToken: string | undefined): number {
    const row = sessionToken
      ? (db.prepare("SELECT user_id FROM sessions WHERE token=?").get(sessionToken) as
          | { user_id: number }
          | undefined)
      : undefined;
    if (!row) throw new HttpError(401, "unauthorized");
    return row.user_id;
  }

  function ownedCall(userId: number, callId: string): CallRow {
    const call = getCall(db, Number(callId));
    if (!call || call.caller_id !== userId)
      throw new HttpError(404, "call_not_found");
    return call;
  }

  const validPhone = (phone: unknown): phone is string =>
    typeof phone === "string" && /^\+\d{10,15}$/.test(phone);

  async function route(
    method: string,
    pathname: string,
    payload: RequestBody,
    sessionToken?: string,
  ): Promise<RouteResult> {
    const timestamp = now();

    if (method === "POST" && pathname === "/auth/otp/request") {
      if (!validPhone(payload?.phone)) throw new HttpError(400, "invalid_phone");
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      db.prepare(
        "INSERT INTO otps (phone, code, expires_at, attempts) VALUES (?,?,?,0) " +
          "ON CONFLICT(phone) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, attempts=0",
      ).run(payload.phone, code, timestamp + OTP_TTL_MS);
      console.log(`[mock-sms] OTP for ${payload.phone}: ${code}`);
      return {
        status: 200,
        body: {
          ok: true,
          expires_in_seconds: OTP_TTL_MS / 1000,
          ...(devMode ? { dev_code: code } : {}),
        },
      };
    }

    if (method === "POST" && pathname === "/auth/otp/verify") {
      if (!validPhone(payload?.phone) || typeof payload?.code !== "string")
        throw new HttpError(400, "invalid_request");
      const otp = db
        .prepare("SELECT * FROM otps WHERE phone=?")
        .get(payload.phone) as
        | { code: string; expires_at: number; attempts: number }
        | undefined;
      if (!otp || otp.expires_at < timestamp)
        throw new HttpError(401, "otp_expired_or_missing");
      if (otp.attempts >= OTP_MAX_ATTEMPTS)
        throw new HttpError(429, "too_many_attempts");
      if (otp.code !== payload.code) {
        db.prepare("UPDATE otps SET attempts = attempts + 1 WHERE phone=?").run(
          payload.phone,
        );
        throw new HttpError(401, "otp_invalid");
      }
      const result = inTransaction(db, () => {
        db.prepare("DELETE FROM otps WHERE phone=?").run(payload.phone);
        db.prepare(
          "INSERT OR IGNORE INTO users (phone, balance) VALUES (?, 0)",
        ).run(payload.phone);
        const user = db
          .prepare("SELECT id FROM users WHERE phone=?")
          .get(payload.phone) as { id: number };
        const token = randomBytes(24).toString("hex");
        db.prepare("INSERT INTO sessions (token, user_id) VALUES (?,?)").run(
          token,
          user.id,
        );
        return { token, balance: balanceFor(user.id) };
      });
      return { status: 200, body: result };
    }

    const userId = requireUser(sessionToken);

    if (method === "GET" && pathname === "/wallet") {
      return {
        status: 200,
        body: { balance: balanceFor(userId), currency: "INR" },
      };
    }

    if (method === "POST" && pathname === "/wallet/topups") {
      const amount = payload?.amount;
      if (!Number.isInteger(amount) || amount < 1 || amount > MAX_TOPUP)
        throw new HttpError(400, "invalid_amount", { max: MAX_TOPUP });
      const balance = inTransaction(db, () => {
        db.prepare("UPDATE users SET balance = balance + ? WHERE id=?").run(
          amount,
          userId,
        );
        db.prepare(
          "INSERT INTO txns (user_id, amount, kind, created_at) VALUES (?,?,?,?)",
        ).run(userId, amount, "topup", timestamp);
        return balanceFor(userId);
      });
      return { status: 200, body: { balance } };
    }

    if (method === "GET" && pathname === "/listeners") {
      return {
        status: 200,
        body: { listeners: db.prepare("SELECT id, name FROM listeners").all() },
      };
    }

    if (method === "POST" && pathname === "/calls") {
      const listenerId = payload?.listener_id;
      if (!Number.isInteger(listenerId))
        throw new HttpError(400, "invalid_listener_id");
      if (!db.prepare("SELECT 1 FROM listeners WHERE id=?").get(listenerId))
        throw new HttpError(404, "listener_not_found");

      return inTransaction(db, () => {
        const existing = db
          .prepare("SELECT id FROM calls WHERE caller_id=? AND status='active'")
          .get(userId) as { id: number } | undefined;
        if (existing) {
          const call = settleCall(db, existing.id, timestamp);
          if (call.status === "active")
            return { status: 200, body: callView(call, timestamp) };
        }
        if (balanceFor(userId) < PRICE_PER_MINUTE)
          throw new HttpError(402, "insufficient_balance", {
            balance: balanceFor(userId),
          });
        const info = db
          .prepare(
            "INSERT INTO calls (caller_id, listener_id, status, started_at, last_heartbeat_at) VALUES (?,?,'active',?,?)",
          )
          .run(userId, listenerId, timestamp, timestamp);
        const call = settleCall(db, Number(info.lastInsertRowid), timestamp);
        return { status: 201, body: callView(call, timestamp) };
      });
    }

    const callRoute = pathname.match(/^\/calls\/(\d+)(?:\/(heartbeat|end))?$/);
    if (callRoute) {
      const [, callId, action] = callRoute;
      const owned = ownedCall(userId, callId);

      if (method === "GET" && !action) {
        return {
          status: 200,
          body: inTransaction(db, () =>
            callView(settleCall(db, owned.id, timestamp), timestamp),
          ),
        };
      }

      if (method === "POST" && action === "heartbeat") {
        return {
          status: 200,
          body: inTransaction(db, () => {
            let call = settleCall(db, owned.id, timestamp);
            if (call.status === "active") {
              db.prepare("UPDATE calls SET last_heartbeat_at=? WHERE id=?").run(
                timestamp,
                call.id,
              );
              call = getCall(db, call.id)!;
            }
            return callView(call, timestamp);
          }),
        };
      }

      if (method === "POST" && action === "end") {
        return {
          status: 200,
          body: inTransaction(db, () => {
            let call = settleCall(db, owned.id, timestamp);
            if (call.status === "active") {
              db.prepare(
                "UPDATE calls SET status='ended', ended_at=?, ended_reason='user' WHERE id=?",
              ).run(timestamp, call.id);
              call = getCall(db, call.id)!;
            }
            return callView(call, timestamp);
          }),
        };
      }
    }

    throw new HttpError(404, "not_found");
  }

  return async function handle(
    method: string,
    pathname: string,
    payload: unknown,
    sessionToken?: string,
  ): Promise<RouteResult> {
    try {
      const requestBody =
        payload && typeof payload === "object"
          ? (payload as RequestBody)
          : {};
      return await route(method, pathname, requestBody, sessionToken);
    } catch (error) {
      if (error instanceof HttpError)
        return {
          status: error.status,
          body: { error: error.message, ...error.extra },
        };
      console.error(error);
      return { status: 500, body: { error: "internal_error" } };
    }
  };
}
