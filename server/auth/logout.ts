import type { Request, Response } from "express";
import { logError } from "../logError";

export type LogoutStore = {
  deletePushRowsForLogout(userId: number, scope: "web" | "apps"): Promise<void>;
};

/**
 * Which push rows this logout may clear. The rows are user-scoped with no device
 * dimension, so an unscoped wipe punishes multi-device accounts: signing out on the
 * phone would silently kill the browser's reminders and vice versa (round-7 adversarial
 * major). The web client (same repo, ships with the server) sends `{"client":"web"}`
 * in the POST body; everything without the marker — the 0.8.x RN app, the 0.9 KMP app,
 * curl, an old cached web shell in an already-open tab — is an app logout and clears
 * only expo+fcm. The shared-device leak stays fixed on both surfaces: the phone's rows
 * die with a phone sign-out, the browser's rows with a browser sign-out.
 */
export function logoutScope(req: Request): "web" | "apps" {
  const body = req.body as unknown;
  if (typeof body === "object" && body !== null && (body as { client?: unknown }).client === "web") return "web";
  return "apps";
}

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
        logError("Logout: session destroy failed", err);
        return res.status(500).json({ error: "Could not log out" });
      }
      if (userId == null) {
        return res.json({ success: true });
      }
      store
        .deletePushRowsForLogout(userId, logoutScope(req))
        .catch((error) => logError("Logout push unsubscribe error", error))
        .then(() => res.json({ success: true }));
    });
  };
}
