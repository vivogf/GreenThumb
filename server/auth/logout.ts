import type { Request, Response } from "express";
import { logError } from "../logError";

export type LogoutStore = {
  deletePushRowsForLogout(userId: number): Promise<void>;
};

/**
 * POST /api/auth/logout — deliberately WITHOUT requireAuth: a logout must also answer a
 * half-expired or cookieless request, so the handler guards every missing piece itself.
 *
 * Order contract: the session is destroyed FIRST, the caller's push rows second — the
 * reverse of the pre-M9 order. Destroy-first is what makes the subscribe-side session
 * revalidation race-safe (server/push/subscriptionQueries.ts): an in-flight subscribe that
 * revalidates inside its locked critical section can never plant a row after the logout,
 * because the session is already gone when the delete section — serialized on the same
 * per-user advisory key — has run. The response still awaits the delete: if it returned
 * early, a quick re-login plus re-subscribe could be overtaken by the late delete in
 * flight. A failing delete never blocks the logout: losing the session is the contract,
 * the rows are best effort.
 */
export function createLogoutHandler({ store }: { store: LogoutStore }) {
  return async (req: Request, res: Response) => {
    const userId = req.session?.userId;
    if (!req.session) {
      // No session middleware or nothing to destroy: logout is trivially achieved.
      return res.json({ success: true });
    }
    req.session.destroy((err) => {
      if (err) {
        return res.status(500).json({ error: "Could not log out" });
      }
      if (userId == null) {
        return res.json({ success: true });
      }
      store
        .deletePushRowsForLogout(userId)
        .catch((error) => logError("Logout push unsubscribe error", error))
        .then(() => res.json({ success: true }));
    });
  };
}
