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

function orderIn(body: string): string[] {
  const out: Array<[number, string]> = [];
  for (const table of ["pushSubscriptions", "expoPushSubscriptions", "fcmPushSubscriptions"]) {
    const at = body.indexOf(`delete(${table})`);
    if (at !== -1) out.push([at, table]);
  }
  return out.sort((a, b) => a[0] - b[0]).map(([, t]) => t);
}

test("deleteAccountCascade deletes push rows web-expo-fcm (the established order)", () => {
  assert.deepEqual(orderIn(methodBody("deleteAccountCascade")), ["pushSubscriptions", "expoPushSubscriptions", "fcmPushSubscriptions"]);
});

test("deletePushRowsForLogout uses the same web-expo-fcm order as the cascade", () => {
  assert.deepEqual(orderIn(methodBody("deletePushRowsForLogout")), ["pushSubscriptions", "expoPushSubscriptions", "fcmPushSubscriptions"]);
});

test("deleteAccountCascade locks the users row before deleting session rows", () => {
  // One global row-lock order with commitPendingRecoveryKey (users row first, then session
  // rows). Without it a concurrent account deletion + recovery-key commit deadlocked (40P01,
  // real round-5 adversarial repro). The retry behavior itself is unit-tested for real in
  // push/lockRetry.test.ts.
  const body = methodBody("deleteAccountCascade");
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
  const body = methodBody("deleteAccountCascade");
  const lockAt = body.indexOf("lockPushLogout(tx, userId)");
  assert.notEqual(lockAt, -1, "the cascade takes the shared push lock");
  const firstDeleteAt = body.indexOf("tx.delete(");
  assert.ok(lockAt < firstDeleteAt, "the lock precedes every delete in the cascade");
});
