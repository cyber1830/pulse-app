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

export function getCall(db: DatabaseSync, callId: number): CallRow | undefined {
  return db.prepare("SELECT * FROM calls WHERE id = ?").get(callId) as
    | CallRow
    | undefined;
}

function endCall(db: DatabaseSync, call: CallRow, at: number, reason: string) {
  db.prepare(
    "UPDATE calls SET status='ended', ended_at=?, ended_reason=? WHERE id=? AND status='active'",
  ).run(at, reason, call.id);
}

export function settleCall(
  db: DatabaseSync,
  callId: number,
  timestamp: number,
): CallRow {
  let call = getCall(db, callId)!;
  if (call.status !== "active") return call;

  const staleAt = call.last_heartbeat_at + STALE_MS;
  const effectiveTime = Math.min(timestamp, staleAt);

  const minutesStarted =
    Math.floor((effectiveTime - call.started_at) / MINUTE_MS) + 1;
  while (call.billed_minutes < minutesStarted) {
    const row = db
      .prepare("SELECT balance FROM users WHERE id=?")
      .get(call.caller_id) as { balance: number };
    if (row.balance < PRICE_PER_MINUTE) {
      endCall(
        db,
        call,
        call.started_at + call.billed_minutes * MINUTE_MS,
        "insufficient_balance",
      );
      return getCall(db, callId)!;
    }
    const minute = call.billed_minutes;
    db.prepare("UPDATE users SET balance = balance - ? WHERE id=?").run(
      PRICE_PER_MINUTE,
      call.caller_id,
    );
    db.prepare(
      "INSERT INTO txns (user_id, amount, kind, call_id, minute_index, created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      call.caller_id,
      -PRICE_PER_MINUTE,
      "call_debit",
      call.id,
      minute,
      call.started_at + minute * MINUTE_MS,
    );
    db.prepare("UPDATE calls SET billed_minutes = ? WHERE id=?").run(
      minute + 1,
      call.id,
    );
    call = getCall(db, callId)!;
  }

  if (effectiveTime < timestamp) endCall(db, call, effectiveTime, "timeout");
  return getCall(db, callId)!;
}

export function sweepCalls(db: DatabaseSync, timestamp: number) {
  const ids = db
    .prepare("SELECT id FROM calls WHERE status='active'")
    .all() as { id: number }[];
  for (const { id } of ids) {
    db.exec("BEGIN IMMEDIATE");
    try {
      settleCall(db, id, timestamp);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
