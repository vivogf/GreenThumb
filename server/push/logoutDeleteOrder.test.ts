import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Deadlock invariant across two multi-table transactions: deletePushRowsForLogout and
// deleteAccountCascade both delete push rows of expo_push_subscriptions and
// fcm_push_subscriptions inside one transaction. Row locks are taken in statement order,
// so both must use ONE global table order — expo before fcm, the order the account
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
  for (const table of ["expoPushSubscriptions", "fcmPushSubscriptions"]) {
    const at = body.indexOf(`delete(${table})`);
    if (at !== -1) out.push([at, table]);
  }
  return out.sort((a, b) => a[0] - b[0]).map(([, t]) => t);
}

test("deleteAccountCascade deletes push rows expo-before-fcm (the established order)", () => {
  assert.deepEqual(orderIn(methodBody("deleteAccountCascade")), ["expoPushSubscriptions", "fcmPushSubscriptions"]);
});

test("deletePushRowsForLogout uses the same expo-before-fcm order as the cascade", () => {
  assert.deepEqual(orderIn(methodBody("deletePushRowsForLogout")), ["expoPushSubscriptions", "fcmPushSubscriptions"]);
});
