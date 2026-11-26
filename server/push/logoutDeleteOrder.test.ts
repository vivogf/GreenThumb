import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Deadlock invariant across two multi-table transactions: deletePushRowsForLogout and
// deleteAccountCascade both delete push rows of push_subscriptions, expo_push_subscriptions
// and fcm_push_subscriptions inside one transaction. Row locks are taken in statement order,
// so both must use ONE global table order — web before expo before fcm, the order the account
// cascade already had — or a concurrent logout + account deletion can hold one table
// each and deadlock (Postgres aborts one, the account deletion fails).
// No test database covers this, so the order is pinned at the source: the same rule a
// reviewer applies, made repeatable. Evidence style follows the migration-file tests.

const SOURCE = readFileSync(join(import.meta.dirname, "..", "storage.ts"), "utf8");

function methodBody(name: string): string {
  const start = SOURCE.indexOf(`async ${name}(`);
  assert.notEqual(start, -1, `${name} exists in storage.ts`);
  // The body ends at the next method of the class — good enough for order comparison.
  const rest = SOURCE.slice(start);
  const next = rest.slice(10).search(/\n  async \w+\(/);
  return next === -1 ? rest : rest.slice(0, next + 10);
}

/** The cascade lives in a top-level function (so a test can run it on its own database). */
function cascadeBody(): string {
  const start = SOURCE.indexOf("export async function deleteAccountCascadeOn(");
  assert.notEqual(start, -1, "deleteAccountCascadeOn exists in storage.ts");
  const end = SOURCE.indexOf("\nexport const storage", start);
  return SOURCE.slice(start, end === -1 ? undefined : end);
}

test("DbStorage.deleteAccountCascade runs the shared cascade on the app database", () => {
  assert.match(methodBody("deleteAccountCascade"), /return deleteAccountCascadeOn\(db, userId\);/);
});

function orderIn(body: string): string[] {
  const out: Array<[number, string]> = [];
  for (const table of ["pushSubscriptions", "expoPushSubscriptions", "fcmPushSubscriptions"]) {
    const at = body.indexOf(`delete(${table})`);
    if (at !== -1) out.push([at, table]);
  }
  return out.sort((a, b) => a[0] - b[0]).map(([, t]) => t);
}

test("deleteAccountCascade deletes push rows web-expo-fcm (the established order)", () => {
  assert.deepEqual(orderIn(cascadeBody()), ["pushSubscriptions", "expoPushSubscriptions", "fcmPushSubscriptions"]);
});

test("deletePushRowsForLogout uses the same web-expo-fcm order as the cascade", () => {
  assert.deepEqual(orderIn(methodBody("deletePushRowsForLogout")), ["pushSubscriptions", "expoPushSubscriptions", "fcmPushSubscriptions"]);
});

test("deleteAccountCascade locks the users row before deleting session rows", () => {
  // One global row-lock order with commitPendingRecoveryKey (users row first, then session
  // rows). Without it a concurrent account deletion + recovery-key commit deadlocked (40P01,
  // real round-5 adversarial repro). The retry behavior itself is unit-tested for real in
  // push/lockRetry.test.ts.
  const body = cascadeBody();
  const userLockAt = body.indexOf("FOR UPDATE");
  assert.notEqual(userLockAt, -1, "the cascade locks the users row up front");
  assert.ok(/SELECT id FROM users WHERE id[\s\S]{0,80}FOR UPDATE/.test(body.slice(Math.max(0, userLockAt - 120), userLockAt + 12)), "the lock is on the users row");
  const sessionDeleteAt = body.indexOf('DELETE FROM "session"');
  assert.notEqual(sessionDeleteAt, -1);
  assert.ok(userLockAt < sessionDeleteAt, "the users-row lock precedes the session rows delete");
});

test("deleteAccountCascade takes the shared per-user push advisory lock before deleting rows", () => {
  // Without it a concurrent subscribe can pass its revalidation before the cascade and insert
  // after it — an orphaned push row with no user behind it (round-4 adversarial repro, 5/5).
  const body = cascadeBody();
  const lockAt = body.indexOf("lockPushLogout(tx, userId)");
  assert.notEqual(lockAt, -1, "the cascade takes the shared push lock");
  const firstDeleteAt = body.indexOf("tx.delete(");
  assert.ok(lockAt < firstDeleteAt, "the lock precedes every delete in the cascade");
});

// The web subscribe critical-section wiring, pinned at the source like the delete orders
// above: the four steps in their one safe order, and the route's SESSION_GONE mapping.
// Round-7 scrutiny minor — the SQL shapes were pinned but the wiring itself was not.

test("savePushSubscription (web) runs lock, sid revalidation, OR clear, insert — in that order", () => {
  const body = methodBody("savePushSubscription");
  const lockAt = body.indexOf('lockPushSubscribe(tx, "web"');
  const revalidateAt = body.indexOf("callerSessionAlive(tx");
  const clearAt = body.indexOf("clearWebRowsForSubscribe(tx");
  const insertAt = body.indexOf(".insert(pushSubscriptions)");
  assert.ok(lockAt !== -1, "the web advisory locks open the transaction");
  assert.ok(revalidateAt !== -1, "the sid-exact revalidation is inside the section");
  assert.ok(clearAt !== -1, "the OR clear runs before the insert");
  assert.ok(insertAt !== -1, "the insert is inside the transaction");
  assert.ok(lockAt < revalidateAt && revalidateAt < clearAt && clearAt < insertAt, "the one safe order");
});

test("the mobile saves use the same critical-section order as the web save", () => {
  for (const [method, table, clear] of [
    ["saveExpoPushSubscription", "expo", "clearExpoRowsForSubscribe(tx"],
    ["saveFcmPushSubscription", "fcm", "clearFcmRowsForSubscribe(tx"],
  ] as const) {
    const body = methodBody(method);
    const lockAt = body.indexOf(`lockPushSubscribe(tx, "${table}"`);
    const revalidateAt = body.indexOf("callerSessionAlive(tx");
    const clearAt = body.indexOf(clear);
    const insertAt = body.indexOf(".insert(");
    assert.ok(lockAt !== -1 && revalidateAt !== -1 && clearAt !== -1 && insertAt !== -1, `${method}: all four steps present`);
    assert.ok(lockAt < revalidateAt && revalidateAt < clearAt && clearAt < insertAt, `${method}: the one safe order`);
  }
});

test("all three subscribe routes pass req.sessionID and map SESSION_GONE to 401", () => {
  const routes = readFileSync(join(import.meta.dirname, "..", "routes.ts"), "utf8");
  const posts = routes.split('app.post("/api/push/subscribe');
  // split yields a chunk per subscribe route (web is the bare "/subscribe" path)
  const routeChunks = posts.slice(1);
  assert.equal(routeChunks.length, 3, "web, expo and fcm subscribe routes");
  for (const chunk of routeChunks) {
    const body = chunk.slice(0, chunk.indexOf('app.delete(') === -1 ? 4000 : chunk.indexOf('app.delete('));
    assert.ok(body.includes("req.sessionID"), "the route passes the caller's sid");
    assert.ok(body.includes("isSubscribeSessionGone(error)"), "SESSION_GONE is mapped");
    assert.ok(/401\)/.test(body) || body.includes("401"), "to 401");
  }
});
