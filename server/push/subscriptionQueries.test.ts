import { test } from "node:test";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { clearExpoRowsForSubscribe, clearFcmRowsForSubscribe, pushSubscribeLockKeys } from "./subscriptionQueries";

// drizzle.mock() builds the real SQL with no connection, so these check the statements the store sends.
const db = drizzle.mock();

// One device token can serve only one account. The clearing delete before the insert of a
// (re)subscribe must therefore cover two row sets in ONE statement: the caller's own rows
// (old token replaced) and ANY user's row already holding this exact token (the device moved
// to a new account — after sign-out or a reinstall the other row would keep the old account's
// reminders flowing to this device).

test("fcm subscribe-clear deletes by user OR by token in one statement", () => {
  const q = clearFcmRowsForSubscribe(db, 7, "tok-abc").toSQL();
  assert.match(q.sql, /^delete from "fcm_push_subscriptions"/);
  assert.match(q.sql, /where \("fcm_push_subscriptions"\."user_id" = \$\d+ or "fcm_push_subscriptions"\."fcm_token" = \$\d+\)/);
  assert.deepEqual(q.params, [7, "tok-abc"]);
});

test("fcm subscribe-clear never narrows to the user alone (the token-of-another-user case)", () => {
  const q = clearFcmRowsForSubscribe(db, 7, "tok-abc").toSQL();
  // A user-only WHERE would leave the other account's row with the same token in place.
  assert.ok(!/where "fcm_push_subscriptions"\."user_id" = \$\d+$/.test(q.sql), q.sql);
});

test("expo subscribe-clear deletes by user OR by token in one statement", () => {
  const q = clearExpoRowsForSubscribe(db, 3, "ExponentPushToken[xxxx]").toSQL();
  assert.match(q.sql, /^delete from "expo_push_subscriptions"/);
  assert.match(q.sql, /where \("expo_push_subscriptions"\."user_id" = \$\d+ or "expo_push_subscriptions"\."expo_push_token" = \$\d+\)/);
  assert.deepEqual(q.params, [3, "ExponentPushToken[xxxx]"]);
});

test("expo subscribe-clear never narrows to the user alone", () => {
  const q = clearExpoRowsForSubscribe(db, 3, "ExponentPushToken[xxxx]").toSQL();
  assert.ok(!/where "expo_push_subscriptions"\."user_id" = \$\d+$/.test(q.sql), q.sql);
});

// The clear+insert of one subscribe runs inside a transaction that first takes two
// pg_advisory_xact_lock keys — the user key and the token key — in ONE deterministic order
// (user before token). Without them, two overlapping same-token subscribes can both pass
// the delete and then insert a row each (no unique constraint exists, and the mission
// forbids a migration), so the device would carry two accounts' reminder rows again.

test("subscribe lock keys come user-first per table (the sequence order IS the deadlock protection)", () => {
  for (const table of ["fcm", "expo"] as const) {
    const keys = pushSubscribeLockKeys(table, 7, "tok-abc");
    assert.deepEqual(keys, [`pushsub:${table}:u:7`, `pushsub:${table}:t:tok-abc`]);
  }
});

test("subscribe lock keys carry the table namespace, so fcm and expo never serialize against each other", () => {
  assert.notDeepEqual(pushSubscribeLockKeys("fcm", 7, "tok-abc"), pushSubscribeLockKeys("expo", 7, "tok-abc"));
});


