import type { Request, Response } from "express";
import type { DeletedAccountPhotos } from "../storage";
import { logError } from "../logError";

export interface DeleteAccountDeps {
  deleteAccountCascade(userId: number): Promise<DeletedAccountPhotos>;
  removePhotos(deleted: DeletedAccountPhotos): Promise<void>;
}

/**
 * DELETE /api/auth/account (KMP app; Google Play requires in-app account deletion).
 * Wipes every row tied to the user (all of the user's sessions included), then the user row
 * itself. After a 200 every session is gone: the client's next /api/auth/me with the old
 * cookie gets 401, and login with the old recovery key is impossible.
 *
 * Any failure answers 500 with a fixed message: the KMP app shows the response body verbatim
 * in its error dialog, and a Postgres message can carry row values.
 */
export function createDeleteAccountHandler(deps: DeleteAccountDeps) {
  return async (req: Request, res: Response) => {
    try {
      const deleted = await deps.deleteAccountCascade(req.session.userId!);
      await deps.removePhotos(deleted);
      req.session.destroy((err) => {
        if (err) {
          logError("Account deletion: session destroy failed", err);
          return res.status(500).json({ error: "Could not log out" });
        }
        res.json({ success: true });
      });
    } catch (error) {
      logError("Account deletion error", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };
}
