// The GET status and DELETE unsubscribe routes of the three push channels (web, Expo, FCM) behind requireAuth.
// Both kinds are the same shape for every channel; only the store call, the log label and (for DELETE) the
// success body differ. The POST subscribe routes stay in routes.ts (see push/logoutDeleteOrder.test.ts).
import type { Request, Response } from "express";
import { logError, respondServerError } from "../logError";

/** GET: {subscribed: bool} from the store's row for the session user; a store error answers 500. */
export function subscriptionStatusHandler(label: string, find: (userId: number) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const row = await find(req.session.userId!);
      res.json({ subscribed: !!row });
    } catch (error) {
      respondServerError(res, label, error);
    }
  };
}

/** DELETE: removes the session user's row and answers `ok`; a store error answers 400 as before. */
export function unsubscribeHandler(label: string, remove: (userId: number) => Promise<unknown>, ok: object) {
  return async (req: Request, res: Response) => {
    try {
      await remove(req.session.userId!);
      res.json(ok);
    } catch (error: any) {
      logError(label, error);
      res.status(400).json({ error: error.message });
    }
  };
}
