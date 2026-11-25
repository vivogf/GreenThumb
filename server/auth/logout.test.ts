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

test("a user with no push rows logs out cleanly (deletes are unconditional, no lookups first)", async () => {
  const cookie = await loginAs(9);
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200);
  // Exactly two store calls, both deletes for the user — the handler must not depend on a prior GET.
  assert.deepEqual(calls.filter((c) => c[0] !== "sessionDestroy").sort(), [["deleteExpo", 9], ["deleteFcm", 9]]);
});
