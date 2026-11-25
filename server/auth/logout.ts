import type { Request, Response } from "express";
import { logError } from "../logError";

export type LogoutStore = {
  deleteFcmPushSubscription(userId: number): Promise<void>;
  deleteExpoPushSubscription(userId: number): Promise<void>;
};

/**
 * POST /api/auth/logout — deliberately WITHOUT requireAuth: a logout must also answer a
 * half-expired or cookieless request, so the handler guards every missing piece itself.
 *
 * Before the session goes, the caller's push subscription rows go too. A sign-out that left
 * them behind kept the device on the old account's daily reminder — also while another
 * account was signed in on the same device. A failing delete never blocks the logout:
 * losing the session is the contract, the rows are best effort.
 */
export function createLogoutHandler({ store }: { store: LogoutStore }) {
  return async (req: Request, res: Response) => {
    const userId = req.session?.userId;
    if (userId != null) {
      // Each delete is caught on its own and BOTH are awaited to completion: a fast failure
      // must not release the logout while the slower delete is still in flight — a late
      // delete after the response could erase a subscription created by a quick re-login.
      const attempt = async (label: string, p: Promise<void>) => {
        try {
          await p;
        } catch (error) {
          logError(label, error);
        }
      };
      await Promise.all([
        attempt("Logout fcm unsubscribe error", store.deleteFcmPushSubscription(userId)),
        attempt("Logout expo unsubscribe error", store.deleteExpoPushSubscription(userId)),
      ]);
    }
    if (!req.session) {
      // No session middleware or nothing to destroy: logout is trivially achieved.
      return res.json({ success: true });
    }
    req.session.destroy((err) => {
      if (err) {
        return res.status(500).json({ error: "Could not log out" });
      }
      res.json({ success: true });
    });
  };
}
