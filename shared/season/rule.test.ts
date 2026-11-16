import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DORMANT_MONTHS,
  SEASON_MODES,
  effectiveWaterIntervalDays,
  hemisphere,
  hemisphereForLatitude,
  isSeasonMode,
  nextWaterDue,
  type SeasonMode,
} from "./rule";
import { calendarDaysFrom } from "../care/dayLabel";
import { isWaterDueForUser, waterScheduleForUser } from "./forUser";

type Vector = {
  name: string;
  tz: string;
  mode: SeasonMode;
  lastWatered: string;
  baseDays: number;
  hemisphere: string;
  effectiveDays: number;
  nextDue: string;
  /** Snooze cases only (architecture §3.2): nextDue = max(seasonal, snoozedUntil); effectiveDays stays seasonal. */
  snoozedUntil?: string | null;
  /** Optional pair: the user-local today and the day count the dashboard shows (negative = overdue). */
  today?: string;
  daysUntil?: number;
};

// Read the shared file itself (not a copy): the KMP app runs the same bytes.
const vectors: Vector[] = JSON.parse(
  readFileSync(fileURLToPath(new URL("./season-vectors.json", import.meta.url)), "utf8"),
);

test("vector file has at least 40 cases", () => {
  assert.ok(vectors.length >= 40, `only ${vectors.length}`);
});

test("vector file has snooze cases on both sides of the seasonal due date", () => {
  const snooze = vectors.filter((v) => "snoozedUntil" in v);
  assert.ok(snooze.length >= 9, `only ${snooze.length}`);
  assert.ok(snooze.some((v) => v.snoozedUntil === v.nextDue), "a case where the snooze wins");
  assert.ok(snooze.some((v) => v.snoozedUntil && v.snoozedUntil < v.nextDue), "a case where the season wins");
  assert.ok(snooze.some((v) => v.snoozedUntil === null), "a null snooze");
});

test("vector file has past snoozes later than the seasonal due, with the overdue count from the snooze", () => {
  const withToday = vectors.filter((v) => "today" in v);
  assert.ok(withToday.length >= 5, `only ${withToday.length}`);
  const pastSnoozeWins = withToday.filter(
    (v) =>
      typeof v.snoozedUntil === "string" &&
      v.snoozedUntil > nextWaterDue(v.lastWatered, v.baseDays, v.mode, v.tz) &&
      v.snoozedUntil < v.today! &&
      v.daysUntil! < 0,
  );
  assert.ok(pastSnoozeWins.length >= 2, `only ${pastSnoozeWins.length}`);
  assert.ok(pastSnoozeWins.some((v) => v.effectiveDays > v.baseDays), "a winter x1.5 variant");
  assert.ok(pastSnoozeWins.some((v) => v.effectiveDays === v.baseDays), "a plain-interval variant");
});

for (const [i, v] of vectors.entries()) {
  test(`vector ${i}: ${v.name}`, () => {
    assert.equal(hemisphere(v.tz), v.hemisphere, "hemisphere");
    assert.equal(effectiveWaterIntervalDays(v.baseDays, v.lastWatered, v.mode, v.tz), v.effectiveDays, "effectiveDays");
    const due = nextWaterDue(v.lastWatered, v.baseDays, v.mode, v.tz, v.snoozedUntil);
    assert.equal(due, v.nextDue, "nextDue");
    assert.equal("today" in v, "daysUntil" in v, "today and daysUntil come together");
    if (v.today !== undefined) {
      assert.equal(calendarDaysFrom(v.today, due), v.daysUntil, "daysUntil");
      // The dashboard and push read the plant row through forUser.ts, not through nextWaterDue directly.
      const plant = { last_watered_date: v.lastWatered, water_frequency_days: v.baseDays, snoozed_until: v.snoozedUntil };
      const user = { timezone: v.tz, season_mode: v.mode };
      const schedule = waterScheduleForUser(plant, user);
      assert.equal(schedule?.nextDue, v.nextDue, "waterScheduleForUser nextDue");
      assert.equal(calendarDaysFrom(v.today, schedule!.nextDue), v.daysUntil, "dashboard daysUntil");
      assert.equal(isWaterDueForUser(plant, user, v.today), v.daysUntil! <= 0, "push due");
    }
  });
}

const zoneCases: Array<[string, string]> = [
  ["Asia/Singapore", "tropical"],
  ["Singapore", "tropical"],
  ["Africa/Nairobi", "tropical"],
  ["America/Guayaquil", "tropical"],
  ["Australia/Darwin", "tropical"],
  ["Europe/Moscow", "north"],
  ["Asia/Calcutta", "north"],
  ["US/Eastern", "north"],
  ["Atlantic/Reykjavik", "north"],
  ["Iceland", "north"],
  ["Australia/Sydney", "south"],
  ["Australia/ACT", "south"],
  ["America/Sao_Paulo", "south"],
  ["Pacific/Auckland", "south"],
  ["Antarctica/Syowa", "south"],
  ["UTC", "none"],
  ["Etc/UTC", "none"],
  ["Etc/GMT+5", "none"],
  ["GMT", "none"],
  ["", "none"],
  ["Mars/Olympus", "none"],
  ["constructor", "none"],
];
for (const [tz, expected] of zoneCases) {
  test(`hemisphere(${JSON.stringify(tz)}) is ${expected}`, () => {
    assert.equal(hemisphere(tz), expected);
  });
}

test("hemisphere(null) is none", () => {
  assert.equal(hemisphere(null), "none");
  assert.equal(hemisphere(undefined), "none");
});

test("±15° threshold", () => {
  assert.equal(hemisphereForLatitude(15), "north");
  assert.equal(hemisphereForLatitude(-15), "south");
  assert.equal(hemisphereForLatitude(14.99), "tropical");
  assert.equal(hemisphereForLatitude(-14.99), "tropical");
  assert.equal(hemisphereForLatitude(0), "tropical");
  assert.equal(hemisphereForLatitude(undefined), "none");
  assert.equal(hemisphereForLatitude(Number.NaN), "none");
});

test("dormant months: north Nov–Feb, south May–Aug", () => {
  assert.deepEqual([...DORMANT_MONTHS.north], [11, 12, 1, 2]);
  assert.deepEqual([...DORMANT_MONTHS.south], [5, 6, 7, 8]);
});

test("odd base intervals round up", () => {
  for (const [base, expected] of [[1, 2], [3, 5], [7, 11], [9, 14], [2, 3], [10, 15]]) {
    assert.equal(effectiveWaterIntervalDays(base, "2026-12-01", "north", "UTC"), expected, `base ${base}`);
  }
});

test("season comes from the last watering month, not from today", () => {
  assert.equal(nextWaterDue("2026-10-31", 7, "auto", "Europe/Moscow"), "2026-11-07");
  assert.equal(nextWaterDue("2026-11-01", 7, "auto", "Europe/Moscow"), "2026-11-12");
});

test("modes are exactly auto, north, south, off", () => {
  assert.deepEqual([...SEASON_MODES], ["auto", "north", "south", "off"]);
  for (const m of SEASON_MODES) assert.equal(isSeasonMode(m), true);
  for (const bad of ["NORTH", "winter", "", null, 5, ["north"], undefined]) assert.equal(isSeasonMode(bad), false);
});
