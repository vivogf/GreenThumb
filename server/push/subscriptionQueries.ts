import { eq, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { expoPushSubscriptions, fcmPushSubscriptions, pushSubscriptions } from "@shared/schema";

/**
 * The locking and clearing statements behind push subscribe and logout cleanup, as builders
 * over `db` or a transaction, so subscriptionQueries.test.ts can check the exact shapes with
 * drizzle.mock(). Race design (server/auth/logout.ts has the logout half):
 *
 * A push row and a logout must never cross each other: an in-flight subscribe that started
 * before the logout must not land its row after the logout finished. Every critical section
 * therefore serializes on ONE table-independent per-user advisory key — subscribe takes it
 * first, the logout delete section consists of only it — and the subscribe re-validates the
 * caller's session inside its section before inserting. Because the logout destroys the
 * session BEFORE entering its delete section, any subscribe section either ended before it
 * (the delete then removes the fresh row) or starts after it (the session is already gone,
 * the revalidation fails, nothing is inserted). No interleaving leaves a row behind.
 *
 * The token key stays table-namespaced and serializes same-token subscribes of different
 * users (the delete+insert of one subscribe is otherwise not atomic, and no unique
 * constraint may be added without a migration). Lock order is always user key before
 * token key, so overlapping sections serialize instead of deadlocking.
 */
type Db = PgDatabase<PgQueryResultHKT, any, any>;

/** One shared per-user key — logout and both subscribe paths serialize on it. */
export function pushLogoutLockKey(userId: number): string {
  return `pushsub:u:${userId}`;
}

/** The two subscribe lock keys in their fixed order: user key first, token key second. */
export function pushSubscribeLockKeys(table: "fcm" | "expo" | "web", userId: number, token: string): [string, string] {
  return [pushLogoutLockKey(userId), `pushsub:${table}:t:${token}`];
}

/**
 * Every lock wait is bounded to 3s: a stuck row holder must not pin a logout or a subscribe.
 * SET is a utility statement and takes no bind parameters, so the value is a fixed literal —
 * keep it a constant here, never an interpolation.
 */

/**
 * The opening of one subscribe transaction: bounded lock waits, then the user key and the
 * token key in their fixed order. pg_advisory_xact_lock releases at commit/rollback.
 */
export async function lockPushSubscribe(tx: Db, table: "fcm" | "expo" | "web", userId: number, token: string): Promise<void> {
  const [userKey, tokenKey] = pushSubscribeLockKeys(table, userId, token);
  await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${userKey}::text))`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tokenKey}::text))`);
}

/** The opening of the logout delete transaction: bounded wait, only the user key. */
export async function lockPushLogout(tx: Db, userId: number): Promise<void> {
  await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${pushLogoutLockKey(userId)}::text))`);
}

/**
 * The subscribe-side invalidation check, as a fragment builder so the test renders the exact
 * SQL with PgDialect (same pattern as auth/sessions.ts). It must match the caller's OWN sid:
 * a userId-only match passes while another session of the same user is alive, which reopens
 * the in-flight-subscribe race for multi-session accounts. The expiry predicate copies
 * connect-pg-simple's get() verbatim (`expire >= to_timestamp(epoch)`), so a row the store
 * itself would no longer load never counts as alive. `sess` is json; the numeric userId
 * comes back from `->>` as text, hence the String() comparison — same as the cascade.
 */
export function callerSessionAliveSql(userId: number, sid: string, epochSeconds: number) {
  return sql`SELECT 1 AS one FROM "session" WHERE sid = ${sid} AND sess->>'userId' = ${String(userId)} AND expire >= to_timestamp(${epochSeconds}) LIMIT 1`;
}

/**
 * True while the caller's own session row is live. Runs inside the subscribe critical
 * section; when it turns false the subscribe rolls back with SESSION_GONE instead of
 * planting a row the already-finished logout can no longer reach. The session table belongs
 * to connect-pg-simple and is outside the drizzle schema (drizzle-kit push would offer to
 * drop it), so it is addressed with raw SQL — same as the account cascade.
 */
export async function callerSessionAlive(tx: Db, userId: number, sid: string): Promise<boolean> {
  const epochSeconds = Math.ceil(Date.now() / 1000);
  // postgres-js answers a rows array; through the driver's HKT the type degrades to unknown, hence the cast.
  const rows = (await tx.execute(callerSessionAliveSql(userId, sid, epochSeconds))) as unknown[];
  return rows.length > 0;
}

/** Sentinel for the rolled-back stale subscribe; routes map it to 401, never a string match. */
export function subscribeSessionGoneError(): Error {
  return Object.assign(new Error("the session ended before the subscribe finished"), { code: "SESSION_GONE" });
}

export function isSubscribeSessionGone(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "SESSION_GONE";
}

/** FCM table (KMP app): clear the caller's rows and every row holding this token. */
export function clearFcmRowsForSubscribe(db: Db, userId: number, token: string) {
  return db
    .delete(fcmPushSubscriptions)
    .where(or(eq(fcmPushSubscriptions.user_id, userId), eq(fcmPushSubscriptions.fcm_token, token)));
}

/** Expo table (legacy RN app): same rule — one token, one account. */
export function clearExpoRowsForSubscribe(db: Db, userId: number, token: string) {
  return db
    .delete(expoPushSubscriptions)
    .where(or(eq(expoPushSubscriptions.user_id, userId), eq(expoPushSubscriptions.expo_push_token, token)));
}

/** Web-push table (PWA browser client): same rule — one endpoint serves one account. */
export function clearWebRowsForSubscribe(db: Db, userId: number, endpoint: string) {
  return db
    .delete(pushSubscriptions)
    .where(or(eq(pushSubscriptions.user_id, userId), eq(pushSubscriptions.endpoint, endpoint)));
}
