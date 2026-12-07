import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { subscriptionStatusHandler, unsubscribeHandler } from "./subscriptionRoutes";

// The GET status and DELETE unsubscribe factories behind the web, Expo and FCM push routes.
// The session user is fixed at 42; `fail` makes the next store call throw a PostgresError-shaped error.

const SECRET = "endpoint https://push.example/abc";
let fail: boolean;
let row: unknown;
let calls: Array<[string, number]>;
let logs: string[];
const originalError = console.error;

function storeError(): Error {
  return Object.assign(new Error(`connection failed for ${SECRET}`), { name: "PostgresError", code: "57P01" });
}

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).session = { userId: 42 };
    next();
  });
  const find = async (userId: number) => {
    calls.push(["find", userId]);
    if (fail) throw storeError();
    return row;
  };
  const remove = async (userId: number) => {
    calls.push(["remove", userId]);
    if (fail) throw storeError();
  };
  app.get("/status", subscriptionStatusHandler("Test status error", find));
  app.delete("/web", unsubscribeHandler("Test unsubscribe error", remove, { success: true }));
  app.delete("/app", unsubscribeHandler("Test unsubscribe error", remove, { ok: true }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  fail = false;
  row = null;
  calls = [];
  logs = [];
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
});

afterEach(() => {
  console.error = originalError;
});

async function call(method: string, path: string) {
  const r = await fetch(base + path, { method });
  return { status: r.status, body: await r.json() };
}

test("status: a stored row answers subscribed true, none answers false", async () => {
  row = { id: 1 };
  assert.deepEqual(await call("GET", "/status"), { status: 200, body: { subscribed: true } });
  row = null;
  assert.deepEqual(await call("GET", "/status"), { status: 200, body: { subscribed: false } });
  assert.deepEqual(calls, [["find", 42], ["find", 42]]);
  assert.deepEqual(logs, []);
});

test("status: a store error answers 500 and logs only the error name and code", async () => {
  fail = true;
  assert.deepEqual(await call("GET", "/status"), { status: 500, body: { error: "Internal server error" } });
  assert.deepEqual(logs, ["Test status error: PostgresError 57P01"]);
});

test("unsubscribe: removes the session user's row and answers the channel's body", async () => {
  assert.deepEqual(await call("DELETE", "/web"), { status: 200, body: { success: true } });
  assert.deepEqual(await call("DELETE", "/app"), { status: 200, body: { ok: true } });
  assert.deepEqual(calls, [["remove", 42], ["remove", 42]]);
  assert.deepEqual(logs, []);
});

test("unsubscribe: a store error answers 400 as before and logs only the error name and code", async () => {
  fail = true;
  const r = await call("DELETE", "/app");
  assert.equal(r.status, 400);
  assert.deepEqual(logs, ["Test unsubscribe error: PostgresError 57P01"]);
});
