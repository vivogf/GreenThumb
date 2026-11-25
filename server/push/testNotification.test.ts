import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { jsonBodyParser } from "../http";
import { createTestNotificationHandler } from "./testNotification";

// POST /api/push/test with a stored endpoint: the allowlist gates the actual send. A row
// holding a rejected endpoint (only possible for rows stored before the validator existed)
// must produce no sender call, one URL-free log line, and no deletion — while a valid row
// sends exactly once. The sender is a mock; nothing leaves the process.

let server: Server;
let base: string;
let senderCalls: number;
let logs: string[];
let storedEndpoint: string | null;
let deletedFor: number[];

const store = {
  async getPushSubscriptionByUserId(userId: number) {
    if (!storedEndpoint) return null;
    return { user_id: userId, endpoint: storedEndpoint, p256dh: "p", auth: "a" };
  },
  async deletePushSubscription(userId: number) {
    deletedFor.push(userId);
  },
};

function authed(req: any, _res: any, next: any) {
  req.session = { userId: 42 };
  next();
}

before(async () => {
  const app = express();
  app.use(jsonBodyParser);
  app.post(
    "/api/push/test",
    authed,
    createTestNotificationHandler({
      store,
      send: async () => { senderCalls++; },
      log: (line) => logs.push(line),
    } as any),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function reset() {
  senderCalls = 0;
  logs = [];
  deletedFor = [];
  storedEndpoint = null;
}

async function post() {
  const res = await fetch(`${base}/api/push/test`, { method: "POST", headers: { "content-type": "application/json" } });
  return { status: res.status, body: await res.json() };
}

test("a stored endpoint rejected by the allowlist never reaches the sender", async () => {
  reset();
  storedEndpoint = "https://127.0.0.1:9878/ssrf-probe";
  const r = await post();
  assert.equal(senderCalls, 0, "no call for an invalid row");
  assert.notEqual(r.status, 200, "the user hears the failure");
  assert.equal(logs.length, 1, "one log line");
  assert.ok(!logs[0].includes("127.0.0.1"), "no URL in the log line");
  assert.deepEqual(deletedFor, [], "no rows are deleted");
});

test("a valid stored endpoint sends exactly once and answers success", async () => {
  reset();
  storedEndpoint = "https://fcm.googleapis.com/fcm/send/valid-looking";
  const r = await post();
  assert.equal(r.status, 200);
  assert.equal(senderCalls, 1);
  assert.deepEqual(deletedFor, []);
});

test("no stored subscription keeps the legacy no_subscription shape", async () => {
  reset();
  const r = await post();
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { error: "no_subscription" });
  assert.equal(senderCalls, 0);
});
