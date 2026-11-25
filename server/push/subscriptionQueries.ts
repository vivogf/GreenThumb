import { eq, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { expoPushSubscriptions, fcmPushSubscriptions } from "@shared/schema";

/**
 * The clearing delete that runs before the insert of a (re)subscribe, as builders over `db`,
 * so subscriptionQueries.test.ts can render the exact SQL with drizzle.mock().
 *
 * One push token belongs to one device, and one device can serve only one signed-in account.
 * The delete therefore covers two row sets in one statement:
 *  - the caller's own rows (a re-subscribe replaces the old token — the pre-existing upsert);
 *  - ANY user's row already holding this exact token. Without it, when account B subscribes on
 *    a device where account A once subscribed (and A's row survived, e.g. A never logged out),
 *    both rows live on and the device gets BOTH accounts' daily reminders.
 */
type Db = PgDatabase<PgQueryResultHKT, any, any>;

/**
 * The two advisory-lock keys of one subscribe, in the order they must be taken: user key
 * first, token key second. Every caller uses this same order, so overlapping subscribes
 * serialize instead of deadlocking. The keys are inputs to hashtext() — never raw SQL.
 */
export function pushSubscribeLockKeys(table: "fcm" | "expo", userId: number, token: string): [string, string] {
  return [`pushsub:${table}:u:${userId}`, `pushsub:${table}:t:${token}`];
}

/**
 * Serializes the clear+insert of one subscribe inside its transaction. A transaction alone
 * is not enough: two concurrent subscribes of the same token can both pass the delete and
 * then insert a row each (no unique constraint exists on the token, and none may be added
 * without a migration). pg_advisory_xact_lock releases automatically at commit/rollback.
 * The user key also serializes a double re-subscribe of one user with two different tokens.
 */
export async function lockPushSubscribe(tx: Db, table: "fcm" | "expo", userId: number, token: string): Promise<void> {
  const [userKey, tokenKey] = pushSubscribeLockKeys(table, userId, token);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${userKey}::text))`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tokenKey}::text))`);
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
