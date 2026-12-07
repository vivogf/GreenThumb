import test from "node:test";
import assert from "node:assert/strict";
import { sendExpoReminderBatch, type ExpoReminder } from "./expoCronBatch";

function reminder(userId: number): ExpoReminder {
  return { userId, message: { to: `ExponentPushToken[t${userId}]`, title: "t", body: "b" } };
}

/** One chunk per two messages, so the cursor mapping across chunks is exercised. */
const chunkByTwo = (messages: any[]) => {
  const chunks: any[][] = [];
  for (let i = 0; i < messages.length; i += 2) chunks.push(messages.slice(i, i + 2));
  return chunks;
};

test("a failed DeviceNotRegistered cleanup is awaited, logged, and never rejects", async (t) => {
  const errorLines: string[] = [];
  t.mock.method(console, "error", (line: string) => { errorLines.push(line); });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const deleted: number[] = [];
  const result = await sendExpoReminderBatch([reminder(1), reminder(2), reminder(3)], {
    chunk: chunkByTwo,
    send: async (chunk) => chunk.map((m: any) =>
      m.to.includes("t2")
        ? { status: "error" as const, message: "x", details: { error: "DeviceNotRegistered" as const } }
        : { status: "ok" as const, id: "r" }),
    deleteSubscription: async (userId) => { deleted.push(userId); throw new Error("db down"); },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(deleted, [2], "the stale token row of user 2 is deleted");
  assert.deepEqual(result.notified, [1, 3]);
  assert.equal(result.sent, 2);
  assert.equal(result.failed, 1);
  assert.equal(unhandled.length, 0, "no unhandled rejection");
  assert.ok(errorLines.some((l) => l.startsWith("Failed to delete stale Expo subscription")), errorLines.join(" | "));
});

test("a whole chunk failure counts its users as failed and keeps going", async (t) => {
  t.mock.method(console, "error", () => {});
  let call = 0;
  const result = await sendExpoReminderBatch([reminder(1), reminder(2), reminder(3)], {
    chunk: chunkByTwo,
    send: async (chunk) => {
      if (call++ === 0) throw new Error("expo down");
      return chunk.map(() => ({ status: "ok" as const, id: "r" }));
    },
    deleteSubscription: async () => {},
  });
  assert.deepEqual(result.notified, [3]);
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 2);
});

test("an empty batch sends nothing", async () => {
  let sends = 0;
  const result = await sendExpoReminderBatch([], {
    chunk: chunkByTwo,
    send: async () => { sends++; return []; },
    deleteSubscription: async () => {},
  });
  assert.equal(sends, 0);
  assert.deepEqual(result, { notified: [], sent: 0, failed: 0 });
});
