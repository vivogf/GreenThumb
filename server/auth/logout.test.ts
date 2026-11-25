import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
import { jsonBodyParser } from "../http";
import { createLogoutHandler } from "./logout";

// The logout route has no requireAuth: it must answer a signed-in user, a
// cookieless request and a session without userId the same {success: true},
// and it must clear the caller's push rows before the session goes, so the
// device stops getting the signed-out account's reminders.

type Call = [string, ...unknown[]];
let calls: Call[];
let failNext: string | null;
let logs: string[];
// When set, the expo delete waits on this promise before executing — a test can hold
// the delete in flight and prove what the handler does meanwhile.
let expoGate: Promise<void> | null;
const original = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };

// Records the moment express-session destroys the row, so a test can prove
// the push rows went first.
class RecordingStore extends session.MemoryStore {
  destroy(sid: string, callback?: (err?: unknown) => void) {
    calls.push(["sessionDestroy"]);
    super.destroy(sid, callback as (err?: unknown) => void);
  }
}

function storeError(): Error {
  return Object.assign(new Error('connection to "db.internal" failed'), { code: "ECONNREFUSED" });
}

const store = {
  async deleteFcmPushSubscription(userId: number) {
    calls.push(["deleteFcm", userId]);
    if (failNext === "deleteFcm") { failNext = null; throw storeError(); }
  },
  async deleteExpoPushSubscription(userId: number) {
    calls.push(["deleteExpoStart", userId]);
    if (expoGate) await expoGate;
    calls.push(["deleteExpo", userId]);
    if (failNext === "deleteExpo") { failNext = null; throw storeError(); }
  },
};

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use(jsonBodyParser);
  app.use(session({ secret: "test", resave: false, saveUninitialized: false, store: new RecordingStore() }));
  app.post("/api/auth/logout", createLogoutHandler({ store }));
  // Test-only helpers: sign the cookie session in as a user, and read it back.
  app.post("/test/login-as/:id", (req, res) => {
    (req.session as any).userId = Number(req.params.id);
    res.json({ ok: true });
  });
  app.get("/test/whoami", (req, res) => {
    res.json({ userId: (req.session as any)?.userId ?? null });
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  calls = [];
  logs = [];
  failNext = null;
  expoGate = null;
  const capture = (...args: unknown[]) => { logs.push(args.map((a) => String(a)).join(" ")); };
  console.log = capture; console.warn = capture; console.error = capture; console.info = capture; console.debug = capture;
});

afterEach(() => {
  Object.assign(console, original);
});

async function call(method: string, path: string, cookie?: string | null) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${base}${path}`, { method, headers });
  const setCookie = res.headers.get("set-cookie");
  return {
    status: res.status,
    body: await res.json(),
    cookie: setCookie ? setCookie.split(";")[0] : null,
  };
}

async function loginAs(id: number) {
  const r = await call("POST", `/test/login-as/${id}`);
  assert.equal(r.status, 200);
  assert.ok(r.cookie, "session cookie issued");
  return r.cookie!;
}

function indexOf(name: string): number {
  return calls.findIndex((c) => c[0] === name);
}

test("logout deletes the caller's fcm and expo rows BEFORE the session is destroyed", async () => {
  const cookie = await loginAs(42);
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
  assert.deepEqual(calls.find((c) => c[0] === "deleteFcm"), ["deleteFcm", 42]);
  assert.deepEqual(calls.find((c) => c[0] === "deleteExpo"), ["deleteExpo", 42]);
  const destroyAt = indexOf("sessionDestroy");
  assert.ok(destroyAt !== -1, "the session row was destroyed");
  assert.ok(indexOf("deleteFcm") < destroyAt, "fcm delete before destroy");
  assert.ok(indexOf("deleteExpo") < destroyAt, "expo delete before destroy");
  const me = await call("GET", "/test/whoami", cookie);
  assert.equal(me.body.userId, null, "the old cookie no longer carries the user");
});

test("logout without any cookie still answers success and touches no push rows", async () => {
  const r = await call("POST", "/api/auth/logout");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
  assert.equal(indexOf("deleteFcm"), -1);
  assert.equal(indexOf("deleteExpo"), -1);
});

test("logout with a session that has no userId touches no push rows", async () => {
  // A cookie session exists (the login-as route was never hit), so req.session is set but userId is not.
  const r = await call("GET", "/test/whoami");
  assert.equal(r.body.userId, null);
  calls = [];
  const out = await call("POST", "/api/auth/logout", r.cookie);
  assert.equal(out.status, 200);
  assert.equal(indexOf("deleteFcm"), -1);
  assert.equal(indexOf("deleteExpo"), -1);
});

test("a failing fcm delete neither blocks logout nor skips the expo delete", async () => {
  const cookie = await loginAs(7);
  failNext = "deleteFcm";
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { success: true });
  assert.deepEqual(calls.find((c) => c[0] === "deleteExpo"), ["deleteExpo", 7], "expo delete still attempted");
  assert.ok(indexOf("sessionDestroy") !== -1, "session still destroyed");
  const me = await call("GET", "/test/whoami", cookie);
  assert.equal(me.body.userId, null);
  const line = logs.find((l) => l.toLowerCase().includes("logout"));
  assert.ok(line, "the failure was logged with the logout context, not silent");
  assert.ok(line!.includes("ECONNREFUSED"), `the log line carries the error code: ${line}`);
});

test("a failing expo delete does not block logout either", async () => {
  const cookie = await loginAs(8);
  failNext = "deleteExpo";
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
  assert.ok(indexOf("sessionDestroy") !== -1, "session still destroyed");
  const me = await call("GET", "/test/whoami", cookie);
  assert.equal(me.body.userId, null);
});

test("a fast-failing delete never releases the logout while the slower delete is still in flight", async () => {
  // Race repro: fcm rejects immediately, expo is held behind a gate. The handler must not
  // answer — and must not destroy the session — before the expo delete has fully run;
  // a late delete after the response could erase a subscription created by a quick re-login.
  const cookie = await loginAs(77);
  failNext = "deleteFcm";
  let openGate!: () => void;
  expoGate = new Promise<void>((resolve) => { openGate = resolve; });
  calls = [];
  let answered = false;
  const pending = call("POST", "/api/auth/logout", cookie).then((r) => { answered = true; return r; });
  // Give the handler every chance to finish early: several macrotask turns with the gate closed.
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(answered, false, "logout must wait for the in-flight delete even after the other one failed");
  assert.equal(indexOf("deleteExpoStart") !== -1, true, "the expo delete was started");
  assert.equal(indexOf("sessionDestroy"), -1, "the session is not destroyed while a delete is in flight");
  openGate();
  const r = await pending;
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
  assert.ok(indexOf("deleteExpo") < indexOf("sessionDestroy"), "completed expo delete precedes the destroy");
  assert.ok(indexOf("sessionDestroy") !== -1, "session destroyed in the end");
});

test("a user with no push rows logs out cleanly (deletes are unconditional, no lookups first)", async () => {
  const cookie = await loginAs(9);
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200);
  // Exactly one call pair per table, both deletes for the user — the handler must not depend on a prior GET.
  const storeCalls = calls.filter((c) => c[0] !== "sessionDestroy" && c[0] !== "deleteExpoStart").sort();
  assert.deepEqual(storeCalls, [["deleteExpo", 9], ["deleteFcm", 9]]);
});
