// Watering streak (architecture §2.11, §8.8). Pure: the plants, care events, user settings and "now" are
// parameters, so the live endpoint and an exported fixture give the same answer.
//
// Rules:
// - Days are the user's calendar dates (users.timezone, NULL → Europe/Moscow); occurred_on is already one.
// - Counting starts on the day of the user's first care event (any type); earlier days never count.
// - A plant exists from its creation date (user-local). Its waterings are its `water` events plus its current
//   last_watered_date (an implicit watering when no event matches it, e.g. pre-journal data).
// - On day d the plant's reference watering is the latest watering on or before d; with none, the creation date.
//   The plant is overdue on d when its due date is before d. The due date is max(reference + effective interval
//   (season rule), the largest occurred_on + postpone_days among its postpones recorded after the reference
//   watering (postponeAfterWatering, the delete-restore rule) and dated on or before d). A deleted postpone is
//   gone from care_events and counts for nothing. A plant due on d is not overdue on d, so today is clean when
//   nothing is overdue at request time.
// - A day is clean when no existing plant is overdue on it. current = clean run ending today; best = longest
//   clean run, recomputed from current data every time (it may drop after a plant is deleted).
import { addDaysToDateString, localDateInTz } from "@shared/care/userDate";
import { nextWaterDue } from "@shared/season/rule";
import { userSeasonMode, userZone, type SeasonUser } from "@shared/season/forUser";
import { postponeAfterWatering, postponeTarget } from "../journal/careEvents";
import { POSTPONE_MAX_DAYS, POSTPONE_MIN_DAYS } from "../plants/postpone";

export type StreakPlant = {
  id: string;
  /** Instant of creation: a Date or an ISO string (a string without a zone is read as UTC). */
  created_at: string | Date;
  water_frequency_days: number;
  last_watered_date: string;
};

export type StreakEventType = "water" | "fertilize" | "repot" | "prune" | "note" | "photo" | "postpone";
export type StreakEvent = {
  plant_id: string;
  type: StreakEventType | string;
  occurred_on: string;
  /** Set on postpone entries only. */
  postpone_days?: number | null;
  /** Recording instant, `YYYY-MM-DDTHH:MM:SS.ffffffZ` (UTC). */
  created_at?: string | null;
};
export type Streak = { current: number; best: number };

export type StreakInput = {
  plants: StreakPlant[];
  events: StreakEvent[];
  user: SeasonUser;
  now: Date;
};

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function calendarDate(value: unknown): string | null {
  const s = typeof value === "string" ? value.slice(0, 10) : "";
  const m = DATE_ONLY.exec(s);
  if (!m) return null;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return t.getUTCMonth() === Number(m[2]) - 1 && t.getUTCDate() === Number(m[3]) ? s : null;
}

function instantOf(value: string | Date): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string") return null;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  const t = new Date(hasZone || !value.includes("T") ? value : `${value}Z`);
  return Number.isNaN(t.getTime()) ? null : t;
}

const RECORDED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** The instant in the microsecond UTC form the storage uses for created_at, so strings compare in time order. */
function recordedAt(value: string | Date): string | null {
  if (typeof value === "string" && RECORDED_AT.test(value)) return value;
  const t = instantOf(value);
  return t ? t.toISOString().replace("Z", "000Z") : null;
}

type Postpone = { occurred_on: string; created_at: string | null; target: string };

type Timeline = {
  created: string;
  /** When the plant was added: the recording instant of a creation-day reference without a water entry. */
  createdAt: string | null;
  baseDays: number;
  /** Ascending, unique. */
  waterings: string[];
  /** Latest created_at of the water entries on each watering date; implicit waterings have none. */
  wateringRecordedAt: Map<string, string>;
  /** Ascending by occurred_on. */
  postpones: Postpone[];
  /** Index of the next watering after the current day. */
  next: number;
};

type PlantEvents = { waters: StreakEvent[]; postpones: StreakEvent[] };

function buildTimeline(plant: StreakPlant, events: PlantEvents, timezone: string | null | undefined): Timeline | null {
  const base = plant.water_frequency_days;
  if (!Number.isInteger(base) || base < 1) return null;
  const instant = instantOf(plant.created_at);
  if (!instant) return null;
  const set = new Set<string>();
  const wateringRecordedAt = new Map<string, string>();
  for (const e of events.waters) {
    const day = calendarDate(e.occurred_on)!;
    set.add(day);
    const at = e.created_at && RECORDED_AT.test(e.created_at) ? e.created_at : null;
    const prev = wateringRecordedAt.get(day);
    if (at && (prev === undefined || at > prev)) wateringRecordedAt.set(day, at);
  }
  const implicit = calendarDate(plant.last_watered_date);
  if (implicit) set.add(implicit);
  const postpones: Postpone[] = [];
  for (const e of events.postpones) {
    const on = calendarDate(e.occurred_on)!;
    const days = e.postpone_days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < POSTPONE_MIN_DAYS || days > POSTPONE_MAX_DAYS) continue;
    const target = postponeTarget({ occurred_on: on, postpone_days: days });
    const at = e.created_at && RECORDED_AT.test(e.created_at) ? e.created_at : null;
    if (target) postpones.push({ occurred_on: on, created_at: at, target });
  }
  postpones.sort((a, b) => (a.occurred_on < b.occurred_on ? -1 : a.occurred_on > b.occurred_on ? 1 : 0));
  return {
    created: localDateInTz(instant, timezone),
    createdAt: recordedAt(plant.created_at),
    baseDays: base,
    waterings: Array.from(set).sort(),
    wateringRecordedAt,
    postpones,
    next: 0,
  };
}

/** The latest snooze target among the postpones after the reference watering, dated on or before `day`. */
function snoozeOn(t: Timeline, reference: string, day: string): string | null {
  let recorded = t.wateringRecordedAt.get(reference) ?? null;
  // A plant added with today's watering date has no water entry; it was "watered" when it was added.
  if (recorded === null && reference === t.created) recorded = t.createdAt;
  let snooze: string | null = null;
  for (const p of t.postpones) {
    if (p.occurred_on > day) break;
    // Without its own recording instant a postpone can only be placed by date.
    const after = postponeAfterWatering({ occurred_on: p.occurred_on, created_at: p.created_at ?? "" }, reference, p.created_at === null ? null : recorded);
    if (after && (snooze === null || p.target > snooze)) snooze = p.target;
  }
  return snooze;
}

/** Days must be passed in ascending order: the timeline cursor only moves forward. */
function overdueOn(t: Timeline, day: string, mode: ReturnType<typeof userSeasonMode>, zone: string): boolean {
  if (day < t.created) return false;
  while (t.next < t.waterings.length && t.waterings[t.next] <= day) t.next += 1;
  const reference = t.next > 0 ? t.waterings[t.next - 1] : t.created;
  return nextWaterDue(reference, t.baseDays, mode, zone, snoozeOn(t, reference, day)) < day;
}

export function computeStreak({ plants, events, user, now }: StreakInput): Streak {
  const today = localDateInTz(now, user?.timezone);
  let first: string | null = null;
  const byPlant = new Map<string, PlantEvents>();
  for (const e of events) {
    const day = calendarDate(e.occurred_on);
    if (!day) continue;
    if (first === null || day < first) first = day;
    if (e.type !== "water" && e.type !== "postpone") continue;
    let entry = byPlant.get(e.plant_id);
    if (!entry) byPlant.set(e.plant_id, (entry = { waters: [], postpones: [] }));
    (e.type === "water" ? entry.waters : entry.postpones).push(e);
  }
  if (first === null || first > today) return { current: 0, best: 0 };

  const mode = userSeasonMode(user);
  const zone = userZone(user);
  const timelines = plants
    .map((p) => buildTimeline(p, byPlant.get(p.id) ?? { waters: [], postpones: [] }, user?.timezone))
    .filter((t): t is Timeline => t !== null);

  let run = 0;
  let best = 0;
  for (let day = first; day <= today; day = addDaysToDateString(day, 1)) {
    let clean = true;
    // Every timeline must see every day so its cursor stays in step.
    for (const t of timelines) if (overdueOn(t, day, mode, zone)) clean = false;
    run = clean ? run + 1 : 0;
    if (run > best) best = run;
  }
  return { current: run, best };
}
