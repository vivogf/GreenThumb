import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
import { jsonBodyParser } from "../http";
import { createLogoutHandler } from "./logout";

// The logout route has no requireAuth: it must answer a signed-in user, a
// cookieless request and a session without userId the same {success: true}.
// Order contract: the session is destroyed FIRST, then the caller's push rows go
// in one store call. Destroy-first is what makes the subscribe-side session
// revalidation race-safe (see server/push/subscriptionQueries.ts); the response
// still awaits the delete, so a quick re-login cannot meet a late delete in flight.

type Call = [string, ...unknown[]];
let calls: Call[];
let failNext: string | null;
let logs: string[];
// When set, the push-row delete waits on this promise before executing — a test can hold
// the delete in flight and prove what the handler does meanwhile.
let deleteGate: Promise<void> | null;
let failDestroy: boolean;
const original = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };

// Records the moment express-session destroys the row, so a test can prove the order.
class RecordingStore extends session.MemoryStore {
  destroy(sid: string, callback?: (err?: unknown) => void) {
    calls.push(["sessionDestroy"]);
    if (failDestroy) {
      callback?.(new Error("store down"));
      return;
    }
    super.destroy(sid, callback as (err?: unknown) => void);
  }
}

function storeError(): Error {
  return Object.assign(new Error('connection to "db.internal" failed'), { code: "ECONNREFUSED" });
}

const store = {
  async deletePushRowsForLogout(userId: number, scope: "web" | "apps") {
    calls.push(["deletePushRowsStart", userId]);
    if (deleteGate) await deleteGate;
    calls.push(["deletePushRows", userId, scope]);
    if (failNext === "deletePushRows") { failNext = null; throw storeError(); }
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
  deleteGate = null;
  failDestroy = false;
  const capture = (...args: unknown[]) => { logs.push(args.map((a) => String(a)).join(" ")); };
  console.log = capture; console.warn = capture; console.error = capture; console.info = capture; console.debug = capture;
});

afterEach(() => {
  Object.assign(console, original);
});

async function call(method: string, path: string, cookie?: string | null, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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

test("logout destroys the session BEFORE deleting the push rows, then answers success", async () => {
  const cookie = await loginAs(42);
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
  assert.deepEqual(calls.find((c) => c[0] === "deletePushRows"), ["deletePushRows", 42, "apps"]);
  const destroyAt = indexOf("sessionDestroy");
  const deleteAt = indexOf("deletePushRows");
  assert.ok(destroyAt !== -1, "the session row was destroyed");
  assert.ok(deleteAt !== -1, "the push rows were deleted");
  assert.ok(destroyAt < deleteAt, "destroy precedes the delete — the revalidation ordering depends on it");
  const me = await call("GET", "/test/whoami", cookie);
  assert.equal(me.body.userId, null, "the old cookie no longer carries the user");
});

test("a logout carrying the web client marker scopes the delete to web rows", async () => {
  // The browser shell ships with the server and sends {"client":"web"} — a browser sign-out
  // must not kill the expo/fcm rows of the same account's still-signed-in phone (and vice
  // versa for unmarked app logouts), because the rows cannot tell devices apart.
  const cookie = await loginAs(43);
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie, { client: "web" });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.find((c) => c[0] === "deletePushRows"), ["deletePushRows", 43, "web"]);
});

test("a logout without the marker is an apps logout, whatever else the body holds", async () => {
  for (const body of [undefined, {}, { client: "apps" }, { client: "webb" }, { client: 1 }, []]) {
    const cookie = await loginAs(44);
    calls = [];
    const r = await call("POST", "/api/auth/logout", cookie, body);
    assert.equal(r.status, 200);
    assert.deepEqual(calls.find((c) => c[0] === "deletePushRows"), ["deletePushRows", 44, "apps"], `body ${JSON.stringify(body)}`);
  }
});

test("logout without any cookie still answers success and touches no push rows", async () => {
  const r = await call("POST", "/api/auth/logout");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
  assert.equal(indexOf("deletePushRows"), -1);
});

test("logout with a session that has no userId touches no push rows", async () => {
  const r = await call("GET", "/test/whoami");
  assert.equal(r.body.userId, null);
  calls = [];
  const out = await call("POST", "/api/auth/logout", r.cookie);
  assert.equal(out.status, 200);
  assert.equal(indexOf("deletePushRows"), -1);
});

test("a failing push-row delete neither blocks logout nor stays silent", async () => {
  const cookie = await loginAs(7);
  failNext = "deletePushRows";
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { success: true });
  const me = await call("GET", "/test/whoami", cookie);
  assert.equal(me.body.userId, null, "session still gone");
  const line = logs.find((l) => l.toLowerCase().includes("logout"));
  assert.ok(line, "the failure was logged with the logout context, not silent");
  assert.ok(line!.includes("ECONNREFUSED"), `the log line carries the error code: ${line}`);
});

test("the response waits for an in-flight delete, so a quick re-login cannot meet it later", async () => {
  // If the response returned while the delete was still running, a fast re-login plus
  // re-subscribe could be overtaken by that late delete (the round-1 review repro).
  const cookie = await loginAs(77);
  let openGate!: () => void;
  deleteGate = new Promise<void>((resolve) => { openGate = resolve; });
  calls = [];
  let answered = false;
  const pending = call("POST", "/api/auth/logout", cookie).then((r) => { answered = true; return r; });
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(answered, false, "logout must not answer while the delete is in flight");
  assert.equal(indexOf("sessionDestroy") !== -1, true, "the session is already destroyed first");
  assert.equal(indexOf("deletePushRowsStart") !== -1, true, "the delete was started");
  openGate();
  const r = await pending;
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true });
});

test("a failing session destroy answers 500 and never reaches the delete", async () => {
  const cookie = await loginAs(8);
  failDestroy = true;
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: "Could not log out" });
  assert.equal(indexOf("deletePushRows"), -1, "no delete when the session survived");
});

test("a failing session destroy is logged by name and code, never by message", async () => {
  const cookie = await loginAs(10);
  failDestroy = true;
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 500);
  assert.deepEqual(logs, ["Logout: session destroy failed: Error"]);
});

test("the delete is one unconditional store call, no lookups first", async () => {
  const cookie = await loginAs(9);
  calls = [];
  const r = await call("POST", "/api/auth/logout", cookie);
  assert.equal(r.status, 200);
  const storeCalls = calls.filter((c) => c[0] !== "sessionDestroy" && c[0] !== "deletePushRowsStart");
  assert.deepEqual(storeCalls, [["deletePushRows", 9, "apps"]]);
});
