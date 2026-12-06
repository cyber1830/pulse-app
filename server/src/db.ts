import { DatabaseSync } from "node:sqlite";

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id      INTEGER PRIMARY KEY,
      phone   TEXT NOT NULL UNIQUE,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0)
    );
    CREATE TABLE IF NOT EXISTS listeners (
      id   INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS otps (
      phone      TEXT PRIMARY KEY,
      code       TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token   TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS calls (
      id                INTEGER PRIMARY KEY,
      caller_id         INTEGER NOT NULL REFERENCES users(id),
      listener_id       INTEGER NOT NULL REFERENCES listeners(id),
      status            TEXT NOT NULL CHECK (status IN ('active','ended')),
      started_at        INTEGER NOT NULL,
      ended_at          INTEGER,
      last_heartbeat_at INTEGER NOT NULL,
      billed_minutes    INTEGER NOT NULL DEFAULT 0,
      ended_reason      TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_call_per_caller
      ON calls(caller_id) WHERE status = 'active';
    CREATE TABLE IF NOT EXISTS txns (
      id           INTEGER PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id),
      amount       INTEGER NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('topup','call_debit')),
      call_id      INTEGER REFERENCES calls(id),
      minute_index INTEGER,
      created_at   INTEGER NOT NULL,
      UNIQUE (call_id, minute_index)
    );
  `);
  db.prepare(
    "INSERT OR IGNORE INTO users (id, phone, balance) VALUES (1, '+910000000001', 0)",
  ).run();
  db.prepare(
    "INSERT OR IGNORE INTO listeners (id, name) VALUES (1, 'Asha')",
  ).run();
  return db;
}

export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = work();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
