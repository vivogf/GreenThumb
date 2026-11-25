import { test } from "node:test";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { PgDialect } from "drizzle-orm/pg-core";
import { callerSessionAliveSql, clearExpoRowsForSubscribe, clearFcmRowsForSubscribe, clearWebRowsForSubscribe, isSubscribeSessionGone, pushLogoutLockKey, pushSubscribeLockKeys, subscribeSessionGoneError } from "./subscriptionQueries";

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

test("web subscribe-clear deletes by user OR by endpoint in one statement", () => {
  // The endpoint is the web equivalent of a device token: one browser endpoint serves one
  // account, or account A's reminders keep flowing to a browser where B signed in.
  const q = clearWebRowsForSubscribe(db, 5, "https://push.example/ep-1").toSQL();
  assert.match(q.sql, /^delete from "push_subscriptions"/);
  assert.match(q.sql, /where \("push_subscriptions"\."user_id" = \$\d+ or "push_subscriptions"\."endpoint" = \$\d+\)/);
  assert.deepEqual(q.params, [5, "https://push.example/ep-1"]);
});

test("web subscribe-clear never narrows to the user alone", () => {
  const q = clearWebRowsForSubscribe(db, 5, "https://push.example/ep-1").toSQL();
  assert.ok(!/where "push_subscriptions"\."user_id" = \$\d+$/.test(q.sql), q.sql);
});

// The clear+insert of one subscribe runs inside a transaction that first takes two
// pg_advisory_xact_lock keys — the user key and the token key — in ONE deterministic order
// (user before token). Without them, two overlapping same-token subscribes can both pass
// the delete and then insert a row each (no unique constraint exists, and the mission
// forbids a migration), so the device would carry two accounts' reminder rows again.

test("subscribe lock keys come user-first (the sequence order IS the deadlock protection)", () => {
  for (const table of ["fcm", "expo", "web"] as const) {
    const keys = pushSubscribeLockKeys(table, 7, "tok-abc");
    assert.deepEqual(keys, [`pushsub:u:7`, `pushsub:${table}:t:tok-abc`]);
  }
});

test("the user key is table-independent: logout and BOTH subscribe paths serialize on it", () => {
  // The logout delete section and every subscribe section must be mutually exclusive,
  // so they share ONE per-user key. Only the token key stays table-namespaced.
  const [fcmUser] = pushSubscribeLockKeys("fcm", 7, "tok-abc");
  const [expoUser] = pushSubscribeLockKeys("expo", 7, "tok-abc");
  const [webUser] = pushSubscribeLockKeys("web", 7, "tok-abc");
  assert.equal(fcmUser, expoUser);
  assert.equal(fcmUser, webUser);
  assert.equal(fcmUser, pushLogoutLockKey(7));
});

test("token keys keep the table namespace, so subscribes of different tables never serialize pointlessly", () => {
  const [, fcmToken] = pushSubscribeLockKeys("fcm", 7, "tok-abc");
  const [, expoToken] = pushSubscribeLockKeys("expo", 7, "tok-abc");
  const [, webToken] = pushSubscribeLockKeys("web", 7, "tok-abc");
  assert.notEqual(fcmToken, expoToken);
  assert.notEqual(fcmToken, webToken);
  assert.notEqual(expoToken, webToken);
});

// The revalidation is the round-4 fix: multi-session accounts proved that matching userId
// alone is not enough — an in-flight subscribe of session A must fail once session A is
// destroyed, even when session B of the same user is still alive. The predicate mirrors
// connect-pg-simple's own get() (sid AND expire >= to_timestamp(epoch)) plus the user match.

test("callerSessionAliveSql matches the exact sid, the user, and the store's expiry predicate", () => {
  const query = new PgDialect().sqlToQuery(callerSessionAliveSql(42, "sid-abc", 1700000000));
  assert.equal(
    query.sql,
    `SELECT 1 AS one FROM "session" WHERE sid = $1 AND sess->>'userId' = $2 AND expire >= to_timestamp($3) LIMIT 1`,
  );
  assert.deepEqual(query.params, ["sid-abc", "42", 1700000000]);
});

test("callerSessionAliveSql never degrades to a user-only match (the multi-session hole)", () => {
  const query = new PgDialect().sqlToQuery(callerSessionAliveSql(42, "sid-abc", 1700000000));
  assert.ok(query.sql.includes("sid = "), "the caller's own sid is matched");
  assert.ok(!/WHERE sess->>'userId' = \$\d+\s+(AND expire|LIMIT)/.test(query.sql), "userId is never the primary match");
});

test("the revalidation sentinel is a coded error, never a message match", () => {
  const err = subscribeSessionGoneError();
  assert.equal((err as { code?: string }).code, "SESSION_GONE");
  assert.ok(isSubscribeSessionGone(err));
  assert.ok(!isSubscribeSessionGone(new Error("session gone")));
  assert.ok(!isSubscribeSessionGone(Object.assign(new Error("x"), { code: "ECONNREFUSED" })));
});


