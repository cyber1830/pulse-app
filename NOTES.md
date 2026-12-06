# Implementation notes

## Billing

Each call costs ₹1 per started minute. The first minute is charged when the
call is created. This means a caller must already have at least ₹1 in their
wallet to start.

Billing is calculated from the call's start time instead of from a timer in the
app. A minute is considered started at `start + minuteIndex * 60 seconds`.
For example:

- 59 seconds bills ₹1.
- 61 seconds bills ₹2.
- Multiple heartbeats or polls within one minute do not charge twice.

The server records each charge against a minute index. It also uses a database
transaction and a unique ledger key, so repeating an API call or hitting Start
twice should not charge the same minute twice.

## Ending calls

There are three end reasons:

- `user`: the caller pressed End call.
- `insufficient_balance`: the next minute would require money that is no longer
  available.
- `timeout`: the client stopped sending heartbeats for 45 seconds.

When the balance reaches zero after a charge, that already-paid minute is kept.
The call ends at the next minute boundary, not halfway through the minute.
For example, with ₹2 the caller receives two paid minutes and the call ends
when minute three is due.

A five-second sweep in `server/src/index.ts` handles low balance and dead
clients even if no app request arrives. The same checks also run whenever a call
is read or settled.

## Double-tap protection

Start call is protected in two places. The client uses a ref-based synchronous
lock because React state updates are not immediate. The server also reuses an
active call for the same caller instead of creating a second row.

The `one_active_call_per_caller` partial unique index in SQLite is the final
database-level guard. It should prevent a second active call even if concurrent
requests reach the server.

## Authentication

The OTP flow is deliberately mocked:

- OTP is six digits and valid for five minutes.
- Incorrect attempts are limited to five.
- A successful OTP is deleted, so it cannot be reused.
- Verification creates a random session token.
- Protected routes look up the user from that token.

The client keeps the token in memory. Closing or reloading the app logs the
user out.

## Important implementation choices

- SQLite stores whole-rupee integer balances. Negative balances are prevented
  by a database `CHECK`.
- Node's built-in HTTP server and SQLite support keep the backend dependency
  free.
- Transactions use `BEGIN IMMEDIATE` for consistent wallet and call updates.
- Wallet top-ups are integer amounts from ₹1 to ₹1000.
- The client polls call state every second and sends a heartbeat every 15
  seconds.
- The client displays server-provided elapsed time, balance, and remaining
  time. It does not calculate billing.
- `node:test`, an in-memory SQLite database, and a controllable clock make
  billing tests deterministic.

## Trade-offs and work that remains

This project demonstrates the API, state management, and billing rules for a paid call. The audio is not real, and the mock top-up is not connected to a payment provider.In a production version I would add real SMS or an identity provider, token
expiry and refresh, OTP rate limiting, audit logs, payment webhooks, caller and a database suitable for concurrent servers.
