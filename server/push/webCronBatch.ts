/**
 * The web-push pass of the hourly cron, extracted so the skip behavior is executable in
 * tests (round-1 scrutiny major: source-text pins never proved zero sends, one aggregated
 * URL-free log line, no deletion, and no notified mark for rejected rows).
 *
 * Rows whose endpoint fails the allowlist can only predate the validator: they are
 * skipped without a request and counted into one aggregated URL-free log line after the
 * loop — never deleted (no data change, webpush-endpoint-allowlist).
 */
import type { PushSubscription } from "@shared/schema";
import { reminderFor, type ReminderContext } from "./reminders";
import { notifTitle, plantCountText } from "./text";
import { sendWebPushIfAllowed } from "./endpointAllowlist";

export interface WebCronBatchDeps {
  /** The raw sender — webpush.sendNotification in production, a spy in tests. */
  send: (pushSubscription: unknown, payload: string, options: unknown) => Promise<unknown>;
  deleteSubscription: (userId: number) => Promise<unknown>;
  log: (line: string) => void;
}

export interface WebCronBatchResult {
  /** "User <id>: <body>" lines for the cron response — exactly the legacy shape. */
  sent: string[];
  /** Users successfully pushed — the caller persists last_notified_date for them. */
  notified: number[];
}

export async function sendWebReminderBatch(
  subscriptions: PushSubscription[],
  expoUserIds: Set<number>,
  reminderCtx: ReminderContext,
  deps: WebCronBatchDeps,
): Promise<WebCronBatchResult> {
  const sent: string[] = [];
  const notified: number[] = [];
  let skippedInvalidEndpoints = 0;

  for (const subscription of subscriptions) {
    if (expoUserIds.has(subscription.user_id)) continue;
    const reminder = reminderFor(subscription, reminderCtx);
    if (!reminder) continue;

    const pushSubscription = {
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.p256dh,
        auth: subscription.auth,
      },
    };
    const body = plantCountText(reminder.count, reminder.lang);

    try {
      const sendResult = await sendWebPushIfAllowed(
        () =>
          deps.send(
            pushSubscription,
            JSON.stringify({
              title: notifTitle(reminder.lang),
              body,
            }),
            {
              TTL: 86400,
              urgency: "high",
              topic: "plant-care",
            },
          ),
        subscription.endpoint,
      );
      if (sendResult === "skipped") {
        skippedInvalidEndpoints++;
        continue;
      }
      sent.push(`User ${subscription.user_id}: ${body}`);
      notified.push(subscription.user_id);
    } catch (err: any) {
      console.error(`Failed to send notification to user ${subscription.user_id}: ${err?.statusCode ?? err?.name ?? "Error"}`);
      // Remove invalid subscriptions
      if (err.statusCode === 410) {
        await deps.deleteSubscription(subscription.user_id);
      }
    }
  }

  if (skippedInvalidEndpoints > 0) {
    deps.log(`Web-push: skipping stored endpoints for ${skippedInvalidEndpoints} user(s) rejected by the endpoint allowlist`);
  }

  return { sent, notified };
}
