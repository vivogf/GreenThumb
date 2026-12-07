import test from "node:test";
import assert from "node:assert/strict";
import { sendWebReminderBatch } from "./webCronBatch";
import { indexReminderData, type ReminderPlant, type ReminderUser } from "./reminders";

const NOW = new Date("2026-01-20T10:00:00Z");

function fixtureUser(id: number): ReminderUser {
  return { id, timezone: "Europe/Berlin", season_mode: "off", notification_time: "11:00", last_notified_date: null };
}

function duePlant(userId: number): ReminderPlant {
  return {
    id: `p${userId}`,
    user_id: String(userId),
    name: `plant${userId}`,
    water_frequency_days: 14,
    last_watered_date: "2026-01-01",
    fertilize_frequency_days: null,
    last_fertilized_date: null,
    repot_frequency_months: null,
    last_repotted_date: null,
    prune_frequency_months: null,
    last_pruned_date: null,
  };
}

/** A reminder context in which every user in the batch has one due plant. */
function makeCtx(rows: { user_id: number }[]) {
  return {
    ...indexReminderData(rows.map((r) => fixtureUser(r.user_id)), rows.map((r) => duePlant(r.user_id))),
    now: NOW,
    eligible: () => true,
  };
}

function row(userId: number, endpoint: string) {
  return {
    user_id: userId,
    endpoint,
    p256dh: "BP5x-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    auth: "aaaaaaaaaaaaaaaaaaaaaa",
    expiration_time: null,
    language: null,
  };
}

function makeDeps() {
  const sendCalls: string[] = [];
  const deleteCalls: number[] = [];
  const logLines: string[] = [];
  return {
    sendCalls, deleteCalls, logLines,
    deps: {
      send: async (subscription: { endpoint: string }) => { sendCalls.push(subscription.endpoint); },
      deleteSubscription: async (userId: number) => { deleteCalls.push(userId); },
      log: (line: string) => { logLines.push(line); },
    },
  };
}

test("an invalid stored endpoint gets no send, no deletion, and no notified mark", async () => {
  const { sendCalls, deleteCalls, logLines, deps } = makeDeps();
  const rows = [row(7, "https://127.0.0.1:443/evil")];
  const result = await sendWebReminderBatch(rows, new Set(), makeCtx(rows), deps);
  assert.equal(sendCalls.length, 0, "sender must never see the invalid endpoint");
  assert.equal(deleteCalls.length, 0, "skipped rows are never deleted");
  assert.equal(result.notified.length, 0, "skipped users are not marked notified");
  assert.equal(result.sent.length, 0);
  const aggregated = logLines.filter((l) => l.includes("skipping stored"));
  assert.equal(aggregated.length, 1, "exactly one aggregated skip log line");
  assert.match(aggregated[0], /skipping stored endpoints for 1 user/, "count-bearing");
  assert.ok(!/https?:/.test(aggregated[0]), "log line must not contain any URL");
});

test("valid rows are sent once each and their users are notified", async () => {
  const { sendCalls, deleteCalls, logLines, deps } = makeDeps();
  const rows = [
    row(7, "https://fcm.googleapis.com/fcm/send/abc"),
    row(8, "https://updates.push.services.mozilla.com/wpush/v2/xyz"),
  ];
  const result = await sendWebReminderBatch(rows, new Set(), makeCtx(rows), deps);
  assert.equal(sendCalls.length, 2);
  assert.deepEqual(result.notified.sort(), [7, 8]);
  assert.equal(result.sent.length, 2);
  assert.equal(deleteCalls.length, 0);
  assert.equal(logLines.filter((l) => l.includes("skipping stored")).length, 0, "no skip line when nothing was skipped");
});

test("users already covered by the expo pass are skipped without a send and without a log", async () => {
  const { sendCalls, deleteCalls, logLines, deps } = makeDeps();
  const rows = [row(7, "https://fcm.googleapis.com/fcm/send/abc")];
  const result = await sendWebReminderBatch(rows, new Set([7]), makeCtx(rows), deps);
  assert.equal(sendCalls.length, 0);
  assert.equal(result.notified.length, 0);
  assert.equal(logLines.filter((l) => l.includes("skipping stored")).length, 0);
});

test("a mixed batch sends only the valid rows and counts the skipped ones in one line", async () => {
  const { sendCalls, deleteCalls, logLines, deps } = makeDeps();
  const rows = [
    row(7, "https://fcm.googleapis.com/fcm/send/abc"),
    row(8, "http://169.254.169.254/latest"),
    row(9, "https://127.0.0.1%2efcm.googleapis.com/x"),
  ];
  const result = await sendWebReminderBatch(rows, new Set(), makeCtx(rows), deps);
  assert.deepEqual(sendCalls, ["https://fcm.googleapis.com/fcm/send/abc"]);
  assert.deepEqual(result.notified, [7]);
  assert.equal(deleteCalls.length, 0);
  const aggregated = logLines.filter((l) => l.includes("skipping stored"));
  assert.equal(aggregated.length, 1);
  assert.match(aggregated[0], /for 2 user/);
});

test("a 410/404 send failure still deletes the subscription row (legacy behavior kept)", async () => {
  const deleteCalls: number[] = [];
  const err: any = new Error("gone");
  err.statusCode = 410;
  const result = await sendWebReminderBatch(
    [row(7, "https://fcm.googleapis.com/fcm/send/abc")],
    new Set(), makeCtx([row(7, "x")]),
    {
      send: async () => { throw err; },
      deleteSubscription: async (userId: number) => { deleteCalls.push(userId); },
      log: () => {},
    },
  );
  assert.deepEqual(deleteCalls, [7], "410 deletes as before");
  assert.equal(result.notified.length, 0);
  assert.equal(result.sent.length, 0);
});

test("a generic send failure neither deletes nor notifies", async () => {
  const deleteCalls: number[] = [];
  const result = await sendWebReminderBatch(
    [row(7, "https://fcm.googleapis.com/fcm/send/abc")],
    new Set(), makeCtx([row(7, "x")]),
    {
      send: async () => { throw new Error("network down"); },
      deleteSubscription: async (userId: number) => { deleteCalls.push(userId); },
      log: () => {},
    },
  );
  assert.equal(deleteCalls.length, 0);
  assert.equal(result.notified.length, 0);
});

test("a failed subscription delete after 410 is logged and does not stop the batch", async (t) => {
  const errorLines: string[] = [];
  t.mock.method(console, "error", (line: string) => { errorLines.push(line); });
  const sendCalls: string[] = [];
  const gone: any = new Error("gone");
  gone.statusCode = 410;
  const rows = [
    row(7, "https://fcm.googleapis.com/fcm/send/abc"),
    row(8, "https://updates.push.services.mozilla.com/wpush/v2/xyz"),
  ];
  const result = await sendWebReminderBatch(rows, new Set(), makeCtx(rows), {
    send: async (subscription: any) => {
      sendCalls.push(subscription.endpoint);
      if (subscription.endpoint.includes("fcm.googleapis.com")) throw gone;
    },
    deleteSubscription: async () => { throw new Error("db down"); },
    log: () => {},
  });
  assert.equal(sendCalls.length, 2, "the next row is still sent");
  assert.deepEqual(result.notified, [8]);
  assert.equal(result.failed, 1);
  assert.ok(errorLines.some((l) => l.startsWith("Failed to delete stale web-push subscription")), errorLines.join(" | "));
});

test("the batch counts sent, failed and skipped rows", async () => {
  const rows = [
    row(7, "https://fcm.googleapis.com/fcm/send/abc"),
    row(8, "http://169.254.169.254/latest"),
    row(9, "https://updates.push.services.mozilla.com/wpush/v2/xyz"),
  ];
  const result = await sendWebReminderBatch(rows, new Set(), makeCtx(rows), {
    send: async (subscription: any) => {
      if (subscription.endpoint.includes("mozilla")) throw new Error("network down");
    },
    deleteSubscription: async () => {},
    log: () => {},
  });
  assert.equal(result.notified.length, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.skipped, 1);
});
