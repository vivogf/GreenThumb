import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEventsQuery, postponeAfterWatering, postponeTarget, recordsWatering, snoozeAfterPostponeDelete, type PostponeEntry } from "./careEvents";

// VAL-WATER-008: which snooze a plant keeps after one of its postpone entries is deleted.
const W = "2026-11-01"; // last watering
const WATER_AT = "2026-11-01T08:00:00.000000Z"; // created_at of the newest water entry

function p(occurred_on: string, postpone_days: number, created_at: string): PostponeEntry {
  return { occurred_on, postpone_days, created_at };
}

test("postponeTarget is occurred_on + postpone_days", () => {
  assert.equal(postponeTarget({ occurred_on: "2026-12-31", postpone_days: 2 }), "2027-01-02");
  assert.equal(postponeTarget({ occurred_on: "2026-11-05", postpone_days: null }), null);
});

test("case 1: the only postpone after the watering is deleted → snooze NULL", () => {
  const p1 = p("2026-11-08", 2, "2026-11-08T09:00:00.000000Z");
  assert.equal(snoozeAfterPostponeDelete(p1, "2026-11-10", W, WATER_AT, []), null);
});

test("case 2: deleting the newest postpone restores the earlier one; deleting the earlier keeps the current", () => {
  const p1 = p("2026-11-08", 1, "2026-11-08T09:00:00.000000Z"); // S1 = 11-09
  const p2 = p("2026-11-09", 2, "2026-11-09T09:00:00.000000Z"); // S2 = 11-11 (current)
  assert.equal(snoozeAfterPostponeDelete(p2, "2026-11-11", W, WATER_AT, [p1]), "2026-11-09");
  assert.equal(snoozeAfterPostponeDelete(p1, "2026-11-11", W, WATER_AT, [p2]), undefined);
});

test("case 3: a postpone before the last watering changes nothing", () => {
  const old = p("2026-10-30", 2, "2026-10-30T09:00:00.000000Z");
  assert.equal(snoozeAfterPostponeDelete(old, null, W, WATER_AT, []), undefined);
});

test("case 4: the largest remaining target wins, even over a later, shorter postpone", () => {
  const p1 = p("2026-11-05", 14, "2026-11-05T09:00:00.000000Z"); // 11-19
  const p2 = p("2026-11-06", 1, "2026-11-06T09:00:00.000000Z"); // 11-07 (current)
  assert.equal(snoozeAfterPostponeDelete(p2, "2026-11-07", W, WATER_AT, [p1]), "2026-11-19");
});

test("postpones on or before the watering day, or created before the newest watering, are not after it", () => {
  const sameDay = p(W, 5, "2026-11-01T07:00:00.000000Z");
  const futureTapBeforeWatering = p("2026-11-02", 9, "2026-11-01T07:30:00.000000Z");
  const current = p("2026-11-08", 1, "2026-11-08T09:00:00.000000Z");
  assert.equal(snoozeAfterPostponeDelete(current, "2026-11-09", W, WATER_AT, [sameDay, futureTapBeforeWatering]), null);
  // Without any water entry (a plant created with a past date) only the date rule applies.
  assert.equal(snoozeAfterPostponeDelete(current, "2026-11-09", W, null, [futureTapBeforeWatering]), "2026-11-11");
});

test("a postpone tapped on the watering day but after the watering counts as after it", () => {
  const before = p(W, 5, "2026-11-01T07:00:00.000000Z");
  const after = p(W, 3, "2026-11-01T09:00:00.000000Z"); // 11-04
  const current = p(W, 1, "2026-11-01T10:00:00.000000Z"); // 11-02
  assert.equal(snoozeAfterPostponeDelete(current, "2026-11-02", W, WATER_AT, [before, after]), "2026-11-04");
  // A backdated tap from before the watering day never counts, even if it reached the server later.
  const backdated = p("2026-10-31", 9, "2026-11-01T11:00:00.000000Z");
  assert.equal(snoozeAfterPostponeDelete(current, "2026-11-02", W, WATER_AT, [backdated]), null);
});

test("equal targets: deleting one of two keeps the snooze", () => {
  const a = p("2026-11-08", 2, "2026-11-08T09:00:00.000000Z");
  const b = p("2026-11-09", 1, "2026-11-09T09:00:00.000000Z");
  assert.equal(snoozeAfterPostponeDelete(b, "2026-11-10", W, WATER_AT, [a]), "2026-11-10");
});

test("recordsWatering: only a forward water date is a watering", () => {
  assert.equal(recordsWatering({ last_watered_date: "2026-11-01" }, { last_watered_date: "2026-11-05" }), true);
  assert.equal(recordsWatering({ last_watered_date: "2026-11-05" }, { last_watered_date: "2026-11-05" }), false);
  assert.equal(recordsWatering({ last_watered_date: "2026-11-05" }, { last_watered_date: "2026-11-01" }), false);
  assert.equal(recordsWatering({ last_watered_date: "2026-11-05" }, { last_fertilized_date: "2026-11-09" }), false);
  assert.equal(recordsWatering({ last_watered_date: "2026-11-05" }, {}), false);
});

test("events query: include=postpone opts in; anything else in include is a 400", () => {
  const q = (query: Record<string, unknown>) => parseEventsQuery(query);
  assert.deepEqual(q({}), { ok: true, data: { limit: 50, before: null, includePostpone: false } });
  assert.equal((q({ include: "postpone" }) as any).data.includePostpone, true);
  assert.equal((q({ include: "" }) as any).data.includePostpone, false);
  assert.equal(q({ include: "photos" }).ok, false);
  assert.equal(q({ include: "postpone,water" }).ok, false);
  assert.equal(q({ include: ["postpone"] }).ok, false);
});

test("postponeAfterWatering: by date, and by recording instant on the watering day", () => {
  const at = (occurred_on: string, created_at: string) => ({ occurred_on, created_at });
  assert.equal(postponeAfterWatering(at("2026-10-31", "2026-11-02T09:00:00.000000Z"), W, WATER_AT), false);
  assert.equal(postponeAfterWatering(at(W, "2026-11-01T09:00:00.000000Z"), W, null), false);
  assert.equal(postponeAfterWatering(at(W, "2026-11-01T07:00:00.000000Z"), W, WATER_AT), false);
  assert.equal(postponeAfterWatering(at(W, "2026-11-01T09:00:00.000000Z"), W, WATER_AT), true);
  assert.equal(postponeAfterWatering(at("2026-11-02", "2026-11-01T07:30:00.000000Z"), W, WATER_AT), false);
  assert.equal(postponeAfterWatering(at("2026-11-02", "2026-11-01T07:30:00.000000Z"), W, null), true);
});
