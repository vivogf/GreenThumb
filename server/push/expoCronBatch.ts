/**
 * The Expo pass of the hourly cron, extracted from routes.ts so the DeviceNotRegistered
 * cleanup is executable in tests (same pattern as webCronBatch.ts). The stale-token
 * delete is awaited and caught: a failed delete is logged and never becomes an
 * unhandled rejection.
 */
import type { ExpoPushMessage, ExpoPushTicket } from "expo-server-sdk";
import { logError } from "../logError";

export interface ExpoReminder {
  userId: number;
  message: ExpoPushMessage;
}

export interface ExpoCronBatchDeps {
  /** expo.chunkPushNotifications in production. */
  chunk: (messages: ExpoPushMessage[]) => ExpoPushMessage[][];
  /** expo.sendPushNotificationsAsync in production. */
  send: (chunk: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>;
  deleteSubscription: (userId: number) => Promise<unknown>;
}

export interface ExpoCronBatchResult {
  /** Users with an ok ticket — the caller marks them notified. */
  notified: number[];
  sent: number;
  failed: number;
}

export async function sendExpoReminderBatch(
  reminders: ExpoReminder[],
  deps: ExpoCronBatchDeps,
): Promise<ExpoCronBatchResult> {
  const notified: number[] = [];
  let failed = 0;
  if (reminders.length === 0) return { notified, sent: 0, failed };

  const chunks = deps.chunk(reminders.map((r) => r.message));
  let cursor = 0;
  for (const chunk of chunks) {
    try {
      const tickets = await deps.send(chunk);
      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i];
        const userId = reminders[cursor + i].userId;
        if (ticket.status === "error") {
          failed++;
          console.error(`Expo push error for user ${userId}: ${ticket.details?.error ?? "error"}`);
          if (ticket.details?.error === "DeviceNotRegistered") {
            // Token is invalid — clean up.
            try {
              await deps.deleteSubscription(userId);
            } catch (err) {
              logError("Failed to delete stale Expo subscription", err);
            }
          }
        } else {
          notified.push(userId);
        }
      }
    } catch (err) {
      // Whole chunk failed — those users are NOT marked notified. With the hourly
      // window the next tick won't re-match them, so they miss today's reminder
      // (acceptable: transient Expo error).
      failed += chunk.length;
      logError("Expo chunk send error", err);
    }
    cursor += chunk.length;
  }
  return { notified, sent: notified.length, failed };
}
