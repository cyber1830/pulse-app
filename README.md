# Pulse

Pulse is a small audio-call demo with a React Native/Expo client and a Node.js
backend. Calls are mocked, but wallet balance and call billing are handled by
the server. The app does not calculate charges or decide whether a call may
continue.

The project has two parts:

- `server/` - API and SQLite database
- `client/` - Expo app

## Requirements

Use Node.js 22.18 or newer. The server uses the built-in TypeScript runner and
`node:sqlite`, so it does not need server dependencies.

The client needs Node.js and npm for Expo.

## Start the server

Open a terminal in the project:

```bash
cd server
npm start
```

The API runs at `http://localhost:3000`. It stores data in `server/pulse.db`
when started from the server directory.

To use another port or database file:

```bash
# Windows PowerShell
$env:PORT="4000"; $env:DB_PATH="C:\temp\pulse.db"; npm start
```

The server also runs a check every five seconds. This keeps calls from staying
active after the balance reaches zero or after the client stops responding.

## Run the client

In a second terminal:

```bash
cd client
npm install
npm start
```

Choose Android, iOS, or web from the Expo screen.

The default API address depends on the platform:

- Web and iOS simulator: `http://localhost:3000`
- Android emulator: `http://10.0.2.2:3000`
- Physical device: set `EXPO_PUBLIC_API_URL` to a reachable LAN address

Example for a physical device:

```bash
# Windows PowerShell
$env:EXPO_PUBLIC_API_URL="http://192.168.1.20:3000"; npm start
```

## Try the demo

The server creates a sample caller and listener when it starts:

- Caller phone: `+910000000001`
- Listener: Asha
- Starting balance: ₹0
- Call cost: ₹1 per minute

To use the app:

1. Enter the sample phone number.
2. Request an OTP.
3. In development, the app fills in the mock code returned by the server.
4. Log in, add ₹5 using **Top up ₹5 (mock)**, and start a call.
5. The call view shows elapsed time, remaining balance, and the server's
   estimated time left.
6. End the call or wait for it to end automatically.

For convenience, OTP codes are printed in the server terminal. The server also
returns `dev_code` unless `NODE_ENV=production`. The OTP expires after five
minutes and can be used only once.

## Running tests

The billing tests use an in-memory SQLite database and a fake clock:

```bash
cd server
npm test
```

The tests cover repeated heartbeats, minute boundaries, insufficient balance,
double-tap call start, stale clients, OTP expiry and reuse, and call ownership.

## API overview

All protected endpoints require:

```text
Authorization: Bearer <token>
```

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/auth/otp/request` | Request a mock OTP |
| `POST` | `/auth/otp/verify` | Exchange a valid OTP for a session token |
| `GET` | `/wallet` | Read the current balance |
| `POST` | `/wallet/topups` | Add ₹1-₹1000 to the wallet |
| `GET` | `/listeners` | List available listeners |
| `POST` | `/calls` | Start or return the active call |
| `GET` | `/calls/:id` | Read and settle a call |
| `POST` | `/calls/:id/heartbeat` | Mark the client as active |
| `POST` | `/calls/:id/end` | End a call |

The top-up endpoint expects JSON in this form:

```bash
curl -X POST http://localhost:3000/wallet/topups \
  -H "authorization: Bearer <token>" \
  -H "content-type: application/json" \
  -d "{\"amount\":5}"
```

## Project scope

This is a working prototype, not a production calling or payments service.
Real audio transport, real SMS delivery, refresh tokens, payments webhooks,
rate limiting, and multi-server database coordination are intentionally not
included.
