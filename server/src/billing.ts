import type { DatabaseSync } from "node:sqlite";

export const MINUTE_MS = 60_000;
export const PRICE_PER_MINUTE = 1;
export const STALE_MS = 45_000;

export type CallRow = {
  id: number;
  caller_id: number;
  listener_id: number;
  status: "active" | "ended";
  started_at: number;
  ended_at: number | null;
  last_heartbeat_at: number;
  billed_minutes: number;
  ended_reason: string | null;
};

export function getCall(db: DatabaseSync, id: number): CallRow | undefined {
  return db.prepare("SELECT * FROM calls WHERE id = ?").get(id) as
    | CallRow
    | undefined;
}

function endCall(db: DatabaseSync, c: CallRow, at: number, reason: string) {
  db.prepare(
    "UPDATE calls SET status='ended', ended_at=?, ended_reason=? WHERE id=? AND status='active'",
  ).run(at, reason, c.id);
}

export function settle(db: DatabaseSync, callId: number, t: number): CallRow {
  let c = getCall(db, callId)!;
  if (c.status !== "active") return c;

  const staleAt = c.last_heartbeat_at + STALE_MS;
  const te = Math.min(t, staleAt);

  const minutesStarted = Math.floor((te - c.started_at) / MINUTE_MS) + 1;
  while (c.billed_minutes < minutesStarted) {
    const row = db
      .prepare("SELECT balance FROM users WHERE id=?")
      .get(c.caller_id) as { balance: number };
    if (row.balance < PRICE_PER_MINUTE) {
      endCall(
        db,
        c,
        c.started_at + c.billed_minutes * MINUTE_MS,
        "insufficient_balance",
      );
      return getCall(db, callId)!;
    }
    const minute = c.billed_minutes;
    db.prepare("UPDATE users SET balance = balance - ? WHERE id=?").run(
      PRICE_PER_MINUTE,
      c.caller_id,
    );
    db.prepare(
      "INSERT INTO txns (user_id, amount, kind, call_id, minute_index, created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      c.caller_id,
      -PRICE_PER_MINUTE,
      "call_debit",
      c.id,
      minute,
      c.started_at + minute * MINUTE_MS,
    );
    db.prepare("UPDATE calls SET billed_minutes = ? WHERE id=?").run(
      minute + 1,
      c.id,
    );
    c = getCall(db, callId)!;
  }

  if (te < t) endCall(db, c, te, "timeout");
  return getCall(db, callId)!;
}

export function sweep(db: DatabaseSync, t: number) {
  const ids = db
    .prepare("SELECT id FROM calls WHERE status='active'")
    .all() as { id: number }[];
  for (const { id } of ids) {
    db.exec("BEGIN IMMEDIATE");
    try {
      settle(db, id, t);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}
