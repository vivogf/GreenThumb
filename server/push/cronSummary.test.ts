import test from "node:test";
import assert from "node:assert/strict";
import { cronSummaryLine, settleWithDeadline } from "./cronSummary";

test("the summary line holds only the counters", () => {
  const line = cronSummaryLine({
    web: { sent: 3, failed: 1, skipped: 2 },
    fcm: { sent: 4, failed: 0 },
    expo: { sent: 1, failed: 2 },
    marked: 8,
    ms: 1234,
  });
  assert.equal(line, "Reminder cron: web sent=3 failed=1 skipped=2, fcm sent=4 failed=0, expo sent=1 failed=2, marked=8, ms=1234");
});

test("settled sends within the deadline write no warning", async () => {
  const warnings: string[] = [];
  const unfinished = await settleWithDeadline([Promise.resolve(), Promise.reject(new Error("x"))], 1000, (l) => warnings.push(l));
  assert.equal(unfinished, 0);
  assert.deepEqual(warnings, []);
});

test("the deadline writes one warning with the number of unfinished sends", async () => {
  const warnings: string[] = [];
  const hung = new Promise<void>(() => {});
  const unfinished = await settleWithDeadline([Promise.resolve(), hung, hung], 20, (l) => warnings.push(l));
  assert.equal(unfinished, 2);
  assert.deepEqual(warnings, ["Reminder cron: FCM deadline 20 ms reached, 2 send(s) unfinished"]);
});

test("the check-plants route writes the summary line to the cron log", async () => {
  // Pins the wiring: staging evidence for VAL-SRV-107 is this line in the server log.
  const { readFileSync } = await import("node:fs");
  const routes = readFileSync(new URL("../routes.ts", import.meta.url), "utf8");
  const cronAt = routes.indexOf('app.post("/api/push/check-plants"');
  assert.notEqual(cronAt, -1);
  const end = routes.indexOf("app.all(\"/api/*\"", cronAt);
  const handler = routes.slice(cronAt, end === -1 ? undefined : end);
  const summaryAt = handler.indexOf("log(cronSummaryLine(");
  assert.notEqual(summaryAt, -1, "the handler logs cronSummaryLine through log()");
  assert.ok(handler.slice(summaryAt).includes('}), "cron");'), "the summary goes to the cron source");
  assert.ok(summaryAt < handler.indexOf("res.json({ success: true"), "the line is written before the response");
});
