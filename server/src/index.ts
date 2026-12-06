import { createServer } from "node:http";
import { openDb } from "./db.ts";
import { createApp } from "./app.ts";
import { sweepCalls } from "./billing.ts";

const db = openDb(process.env.DB_PATH ?? "pulse.db");
const handle = createApp(db);
const PORT = Number(process.env.PORT ?? 3000);

createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    });
    res.end(JSON.stringify(body));
  };
  if (req.method === "OPTIONS") return send(204, {});

  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) return send(413, { error: "payload_too_large" });
  }
  let body: unknown = {};
  try {
    if (raw) body = JSON.parse(raw);
  } catch {
    return send(400, { error: "invalid_json" });
  }

  const token = req.headers.authorization?.replace(/^Bearer /, "");
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const r = await handle(req.method ?? "GET", path, body, token);
  send(r.status, r.body);
}).listen(PORT, "0.0.0.0", () => console.log(`Pulse server on :${PORT}`));

setInterval(() => {
  try {
    sweepCalls(db, Date.now());
  } catch (error) {
    console.error("Call sweep failed:", e);
  }
}, 5_000);
