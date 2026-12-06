import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { createApp } from "../src/app.ts";

function setup() {
  const db = openDb(":memory:");
  let t = 1_700_000_000_000;
  const api = createApp(db, { now: () => t, devMode: true });
  return {
    db,
    api,
    advance: (sec: number) => {
      t += sec * 1000;
    },
    async login(phone = "+910000000001") {
      const r: any = await api("POST", "/auth/otp/request", { phone });
      const v: any = await api("POST", "/auth/otp/verify", {
        phone,
        code: r.body.dev_code,
      });
      assert.equal(v.status, 200);
      return v.body.token as string;
    },
    debits: () =>
      (
        db
          .prepare("SELECT COUNT(*) n FROM txns WHERE kind='call_debit'")
          .get() as any
      ).n as number,
  };
}

async function tick(
  fixture: ReturnType<typeof setup>,
  token: string,
  callId: number,
  sec: number,
) {
  let last: any;
  while (sec > 0) {
    const step = Math.min(15, sec);
    fixture.advance(step);
    sec -= step;
    last = (
      (await fixture.api("POST", `/calls/${callId}/heartbeat`, {}, token)) as any
    ).body;
  }
  return last;
}

async function startCall(fixture: ReturnType<typeof setup>, token: string) {
  const response: any = await fixture.api(
    "POST",
    "/calls",
    { listener_id: 1 },
    token,
  );
  assert.ok(
    response.status === 201 || response.status === 200,
    JSON.stringify(response.body),
  );
  return response.body;
}

test("double heartbeat in the same minute charges only once", async () => {
  const s = setup();
  const tok = await s.login();
  await s.api("POST", "/wallet/topups", { amount: 5 }, tok);
  const call = await startCall(s, tok);
  assert.equal(call.balance, 4);

  s.advance(15);
  const h1: any = await s.api("POST", `/calls/${call.id}/heartbeat`, {}, tok);
  s.advance(1);
  const h2: any = await s.api("POST", `/calls/${call.id}/heartbeat`, {}, tok);
  const h3: any = await s.api("POST", `/calls/${call.id}/heartbeat`, {}, tok);

  for (const h of [h1, h2, h3]) {
    assert.equal(h.body.balance, 4);
    assert.equal(h.body.billed_minutes, 1);
  }
  assert.equal(s.debits(), 1);
});

test("call auto-ends at zero balance with no extra debit", async () => {
  const s = setup();
  const tok = await s.login();
  await s.api("POST", "/wallet/topups", { amount: 2 }, tok);
  const call = await startCall(s, tok);

  let h: any = await tick(s, tok, call.id, 60);
  assert.equal(h.status, "active");
  assert.equal(h.balance, 0);
  assert.equal(h.billed_minutes, 2);

  h = await tick(s, tok, call.id, 60);
  assert.equal(h.status, "ended");
  assert.equal(h.ended_reason, "insufficient_balance");
  assert.equal(h.balance, 0);
  assert.equal(h.billed_minutes, 2);
  assert.equal(h.elapsed_seconds, 120);

  s.advance(30);
  await s.api("POST", `/calls/${call.id}/heartbeat`, {}, tok);
  await s.api("POST", `/calls/${call.id}/end`, {}, tok);
  assert.equal(s.debits(), 2);
  const w: any = await s.api("GET", "/wallet", null, tok);
  assert.equal(w.body.balance, 0);
});

test("billing is per started minute: 59s bills ₹1, 61s bills ₹2", async () => {
  const s = setup();
  const tok = await s.login();
  await s.api("POST", "/wallet/topups", { amount: 10 }, tok);

  let call = await startCall(s, tok);
  s.advance(59);
  let e: any = await s.api("POST", `/calls/${call.id}/end`, {}, tok);
  assert.equal(e.body.charged, 1);

  call = await startCall(s, tok);
  await tick(s, tok, call.id, 61);
  e = await s.api("POST", `/calls/${call.id}/end`, {}, tok);
  assert.equal(e.body.charged, 2);
  assert.equal(e.body.balance, 10 - 1 - 2);
});

test("double-tap on start creates one call and one debit", async () => {
  const s = setup();
  const tok = await s.login();
  await s.api("POST", "/wallet/topups", { amount: 5 }, tok);
  const [a, b]: any[] = await Promise.all([
    s.api("POST", "/calls", { listener_id: 1 }, tok),
    s.api("POST", "/calls", { listener_id: 1 }, tok),
  ]);
  assert.equal(a.body.id, b.body.id);
  assert.equal(s.debits(), 1);
  assert.equal(b.body.balance, 4);
});

test("cannot start a call with zero balance", async () => {
  const s = setup();
  const tok = await s.login();
  const r: any = await s.api("POST", "/calls", { listener_id: 1 }, tok);
  assert.equal(r.status, 402);
});

test("call is dropped (and billing stops) when heartbeats stop", async () => {
  const s = setup();
  const tok = await s.login();
  await s.api("POST", "/wallet/topups", { amount: 10 }, tok);
  const call = await startCall(s, tok);
  s.advance(600);
  const g: any = await s.api("GET", `/calls/${call.id}`, null, tok);
  assert.equal(g.body.status, "ended");
  assert.equal(g.body.ended_reason, "timeout");
  assert.ok(g.body.charged <= 1, `charged ${g.body.charged}`);
});

test("OTP: expires, is single-use, and calls need a valid token", async () => {
  const s = setup();
  const phone = "+910000000001";
  let r: any = await s.api("POST", "/auth/otp/request", { phone });
  s.advance(6 * 60);
  let v: any = await s.api("POST", "/auth/otp/verify", {
    phone,
    code: r.body.dev_code,
  });
  assert.equal(v.status, 401);

  r = await s.api("POST", "/auth/otp/request", { phone });
  v = await s.api("POST", "/auth/otp/verify", { phone, code: r.body.dev_code });
  assert.equal(v.status, 200);
  v = await s.api("POST", "/auth/otp/verify", { phone, code: r.body.dev_code });
  assert.equal(v.status, 401);

  assert.equal(((await s.api("GET", "/wallet", null)) as any).status, 401);
});

test("another user cannot read or end my call", async () => {
  const s = setup();
  const mine = await s.login();
  const other = await s.login("+910000000002");
  await s.api("POST", "/wallet/topups", { amount: 5 }, mine);
  const call = await startCall(s, mine);
  assert.equal(
    ((await s.api("GET", `/calls/${call.id}`, null, other)) as any).status,
    404,
  );
  assert.equal(
    ((await s.api("POST", `/calls/${call.id}/end`, {}, other)) as any).status,
    404,
  );
});
