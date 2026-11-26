import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { createDeleteAccountHandler } from "./deleteAccount";

// DELETE /api/auth/account error answers: a failure (lock contention that outlived the
// retries, or anything else) is a 500 with a fixed message. The Postgres text must never
// reach the client: the KMP app shows the response body verbatim in its error dialog.

let server: Server;
let base: string;
let failWith: unknown;
let removed: string[][];
let destroyed: number;
let logs: string[];
const origError = console.error;

before(async () => {
  const app = express();
  app.delete(
    "/api/auth/account",
    (req: any, _res, next) => {
      req.session = { userId: 7, destroy: (cb: (err?: unknown) => void) => { destroyed++; cb(); } };
      next();
    },
    createDeleteAccountHandler({
      deleteAccountCascade: async () => {
        if (failWith) throw failWith;
        return { photo_urls: ["/uploads/a.jpg"], object_keys: ["k1"] };
      },
      removePhotos: async (deleted) => { removed.push([...deleted.photo_urls, ...deleted.object_keys] as string[]); },
    }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.error = (...args: unknown[]) => { logs.push(args.join(" ")); };
});

after(() => {
  console.error = origError;
  server.close();
});

function reset(err: unknown) {
  failWith = err;
  removed = [];
  destroyed = 0;
  logs = [];
}

test("lock contention that outlived the retries answers 500 with a generic message", async () => {
  const pgError = Object.assign(new Error("canceling statement due to lock timeout"), { name: "PostgresError", code: "55P03" });
  reset(pgError);
  const res = await fetch(`${base}/api/auth/account`, { method: "DELETE" });
  const body = await res.text();
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(body), { error: "Internal server error" });
  assert.ok(!/lock|cancel|statement/i.test(body), "no database text in the body");
  assert.equal(destroyed, 0, "the session survives a failed deletion");
  assert.equal(removed.length, 0, "no photo objects removed when the rows stayed");
  assert.deepEqual(logs, ["Account deletion error: PostgresError 55P03"], "one log line, code only");
});

test("any other failure is also a generic 500", async () => {
  reset(Object.assign(new Error('duplicate key value violates unique constraint "x" Key (recovery_key)=(secret)'), { code: "23505" }));
  const res = await fetch(`${base}/api/auth/account`, { method: "DELETE" });
  const body = await res.text();
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(body), { error: "Internal server error" });
  assert.ok(!body.includes("secret"));
});

test("success keeps the legacy answer and removes the photo objects", async () => {
  reset(null);
  const res = await fetch(`${base}/api/auth/account`, { method: "DELETE" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true });
  assert.equal(destroyed, 1);
  assert.deepEqual(removed, [["/uploads/a.jpg", "k1"]]);
});
