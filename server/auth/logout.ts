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
      try {
        await Promise.all([
          store.deleteFcmPushSubscription(userId),
          store.deleteExpoPushSubscription(userId),
        ]);
      } catch (error) {
        logError("Logout push unsubscribe error", error);
      }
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
