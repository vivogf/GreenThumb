/**
 * The one summary log line of a reminder cron tick, and the capped wait for the FCM
 * sends. Counters only: no user ids, tokens or endpoints.
 */

export interface CronTickCounts {
  web: { sent: number; failed: number; skipped: number };
  fcm: { sent: number; failed: number };
  expo: { sent: number; failed: number };
  marked: number;
  ms: number;
}

export function cronSummaryLine(c: CronTickCounts): string {
  return (
    `Reminder cron: web sent=${c.web.sent} failed=${c.web.failed} skipped=${c.web.skipped}, ` +
    `fcm sent=${c.fcm.sent} failed=${c.fcm.failed}, ` +
    `expo sent=${c.expo.sent} failed=${c.expo.failed}, ` +
    `marked=${c.marked}, ms=${c.ms}`
  );
}

/**
 * Waits for `promises` to settle, at most `ms`. The cap only trims a hung promise so
 * the cron tick never outlasts the next hourly one (firebase-admin has its own 15 s
 * HTTP timeout on FCM sends, so this is belt-and-suspenders). When the cap fires,
 * `warn` gets one line with the number of unfinished promises. Returns that number.
 */
export async function settleWithDeadline(
  promises: Promise<unknown>[],
  ms: number,
  warn: (line: string) => void,
): Promise<number> {
  let settled = 0;
  const all = Promise.allSettled(promises.map((p) => p.finally(() => { settled++; })));
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deadline">((resolve) => { timer = setTimeout(() => resolve("deadline"), ms); });
  const outcome = await Promise.race([all.then(() => "done" as const), deadline]);
  clearTimeout(timer);
  if (outcome === "done") return 0;
  const unfinished = promises.length - settled;
  warn(`Reminder cron: FCM deadline ${ms} ms reached, ${unfinished} send(s) unfinished`);
  return unfinished;
}
