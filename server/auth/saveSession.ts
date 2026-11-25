import type { Request } from "express";

/**
 * Writes the session row NOW instead of leaving it to express-session's end-of-response
 * write. The end write is initiated only when res.end runs — after the handler — and while
 * it is in flight the response bytes are already on the wire, so a fast client can act on
 * the new cookie before the row exists: an immediate logout then finds no session row and
 * no-ops while the late write lands after it (the session is "resurrected"), and an
 * immediate subscribe finds no row to revalidate against (push-signout-unsubscribe).
 * Awaiting the write inside the handler makes the row durable before any response byte.
 */
export function saveSessionNow(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}
