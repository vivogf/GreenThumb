import type { Request, Response } from "express";
import { sendWebPushIfAllowed } from "./endpointAllowlist";

/**
 * POST /api/push/test — the user's own test notification, extracted from routes.ts so the
 * allowlist gate is unit-testable with a mocked sender (webpush-endpoint-allowlist).
 * Response shapes and the expiry-handling are byte-identical to the inline predecessor:
 * a failing send with statusCode 410/404/401/403 still deletes the subscription — the
 * allowlist skip is NOT a send failure and deletes nothing (no data change, per the spec).
 */
export type TestNotificationStore = {
  getPushSubscriptionByUserId(userId: number): Promise<{ endpoint: string; p256dh: string; auth: string } | null>;
  deletePushSubscription(userId: number): Promise<void>;
};

export type TestNotificationDeps = {
  store: TestNotificationStore;
  /** The raw sender — production wires webpush.sendNotification; tests a mock. */
  send: (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string) => Promise<unknown>;
  log: (line: string) => void;
};

export function createTestNotificationHandler(deps: TestNotificationDeps) {
  return async (req: Request, res: Response) => {
    const userId = req.session.userId!;
    try {
      const subscription = await deps.store.getPushSubscriptionByUserId(userId);

      if (!subscription) {
        return res.status(400).json({ error: "no_subscription" });
      }

      const pushSubscription = {
        endpoint: subscription.endpoint,
        keys: {
          p256dh: subscription.p256dh,
          auth: subscription.auth,
        },
      };

      const result = await sendWebPushIfAllowed(
        () =>
          deps.send(
            pushSubscription,
            JSON.stringify({
              title: "GreenThumb 💚",
              body: "Уведомления работают! 🌿",
            }),
          ),
        subscription.endpoint,
      );

      if (result === "skipped") {
        // One log line, no URL — the count form matches the cron's aggregated line.
        deps.log("Web-push: skipped 1 stored endpoint rejected by the endpoint allowlist");
        return res.status(400).json({ error: "invalid_endpoint" });
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error(`Test notification error for user ${userId}: ${error?.statusCode ?? error?.name ?? "Error"}`);
      // 410 Gone or 404 = subscription expired/invalid, 401/403 = VAPID mismatch
      if (error.statusCode === 410 || error.statusCode === 404 || error.statusCode === 401 || error.statusCode === 403) {
        await deps.store.deletePushSubscription(userId);
        return res.status(400).json({ error: "subscription_expired" });
      }
      res.status(400).json({ error: error.message });
    }
  };
}
