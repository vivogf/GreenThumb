import { test } from "node:test";
import assert from "node:assert/strict";
import { isLockContention, retryOnLockContention } from "./lockRetry";

const noSleep = () => Promise.resolve();

function lockError(code: string) {
  return Object.assign(new Error(`pg ${code}`), { code });
}

test("isLockContention matches only the two lock SQLSTATEs", () => {
  assert.equal(isLockContention(lockError("55P03")), true);
  assert.equal(isLockContention(lockError("40P01")), true);
  assert.equal(isLockContention(lockError("23505")), false, "unique violation is not contention");
  assert.equal(isLockContention(new Error("no code")), false);
  assert.equal(isLockContention(null), false);
  assert.equal(isLockContention(undefined), false);
});

test("a 55P03 failure then success returns the success and retries once", async () => {
  let calls = 0;
  const result = await retryOnLockContention(async () => {
    calls++;
    if (calls === 1) throw lockError("55P03");
    return "ok";
  }, { sleep: noSleep });
  assert.equal(result, "ok");
  assert.equal(calls, 2);
});

test("a 40P01 failure then success retries once", async () => {
  let calls = 0;
  const result = await retryOnLockContention(async () => {
    calls++;
    if (calls === 1) throw lockError("40P01");
    return "ok";
  }, { sleep: noSleep });
  assert.equal(result, "ok");
  assert.equal(calls, 2);
});

test("a non-lock error is never retried", async () => {
  let calls = 0;
  await assert.rejects(
    retryOnLockContention(async () => {
      calls++;
      throw lockError("23505");
    }, { sleep: noSleep }),
    (err: any) => err.code === "23505",
  );
  assert.equal(calls, 1, "exactly one attempt");
});

test("persistent contention stops after 3 attempts and raises the last error", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  await assert.rejects(
    retryOnLockContention(async () => {
      calls++;
      throw lockError("55P03");
    }, { sleep: async (ms) => { sleeps.push(ms); } }),
    (err: any) => err.code === "55P03",
  );
  assert.equal(calls, 3, "bounded at 3 attempts");
  assert.deepEqual(sleeps, [200, 400], "backoff grows and never runs after the final attempt");
});
