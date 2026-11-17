// Postpone (smart watering, architecture §3.3 and §9): one plant through POST /api/plants/:id/postpone,
// or every due plant through POST /api/plants/postpone-all {"mode":"snooze"}. A postpone snoozes
// watering until a date and writes a `postpone` journal entry; it never touches last_watered_date.
// postpone-all without that body keeps the pre-0.9 behaviour for old clients.
import type { Request, Response } from "express";
import { addDaysToDateString, localDateInTz } from "@shared/care/userDate";
import { snoozeDate } from "@shared/season/rule";
import { PLANT_NOT_FOUND, requireOwnedPlant } from "./ownership";
import { plantsDueForWatering, userToday, type SchedulePlant, type ScheduleUser } from "../care/schedule";
import type { CareEventRow } from "../journal/eventsRoute";
import { logError } from "../logError";

export const POSTPONE_MIN_DAYS = 1;
export const POSTPONE_MAX_DAYS = 14;
/** The tap date may be up to this many days before the user's today (offline replay)… */
export const POSTPONE_PAST_DAYS = 7;
/** …and one day after it (a device clock slightly ahead of the server's zone). */
export const POSTPONE_FUTURE_DAYS = 1;

export type PostponeInput = { days: number; soil_moist: boolean | null; on: string };
export type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Validates {days, soil_moist?, on?}; a missing `on` is the user's today. */
export function parsePostponeInput(body: unknown, timezone: string | null | undefined, now: Date): ParseResult<PostponeInput> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Expected a JSON object" };
  }
  const { days, soil_moist, on } = body as Record<string, unknown>;
  if (typeof days !== "number" || !Number.isInteger(days) || days < POSTPONE_MIN_DAYS || days > POSTPONE_MAX_DAYS) {
    return { ok: false, error: `days: integer ${POSTPONE_MIN_DAYS}..${POSTPONE_MAX_DAYS}` };
  }
  if (soil_moist !== undefined && soil_moist !== null && typeof soil_moist !== "boolean") {
    return { ok: false, error: "soil_moist: true, false or null" };
  }
  const today = localDateInTz(now, timezone);
  let date = today;
  if (on !== undefined && on !== null) {
    if (typeof on !== "string" || !DATE_ONLY.test(on) || snoozeDate(on) !== on) {
      return { ok: false, error: "on: expected YYYY-MM-DD" };
    }
    if (on < addDaysToDateString(today, -POSTPONE_PAST_DAYS) || on > addDaysToDateString(today, POSTPONE_FUTURE_DAYS)) {
      return { ok: false, error: `on: within ${POSTPONE_PAST_DAYS} days before and ${POSTPONE_FUTURE_DAYS} day after today` };
    }
    date = on;
  }
  return { ok: true, data: { days, soil_moist: soil_moist ?? null, on: date } };
}

export type PostponeAllMode = "legacy" | "snooze";

/** No body, {} or a body without `mode` is the legacy call; any `mode` but "snooze" is refused. */
export function parsePostponeAllMode(body: unknown): ParseResult<PostponeAllMode> {
  if (body === null || typeof body !== "object" || Array.isArray(body) || !("mode" in body)) {
    return { ok: true, data: "legacy" };
  }
  const mode = (body as Record<string, unknown>).mode;
  if (mode === "snooze") return { ok: true, data: "snooze" };
  return { ok: false, error: 'mode: only "snooze" is supported' };
}

export type PostponeResult<P> = { plant: P; event: CareEventRow };

type PostponeEntryFields = { type: string; occurred_on: string; postpone_days?: number | null; soil_moist?: boolean | null };

/**
 * A postpone repeated after it was already applied (the client replays it when the reply was lost): the
 * snooze still equals on + days and the plant has a postpone entry with the same tap date, days and soil
 * answer. Returns the oldest such entry; the caller answers with it and writes nothing. Null = a new postpone.
 * `entries` must be the plant's entries, oldest first, read under the plant row lock.
 */
export function findAppliedPostpone<E extends PostponeEntryFields>(
  snoozedUntil: string | null,
  input: PostponeInput & { until: string },
  entries: readonly E[],
): E | null {
  if (snoozedUntil !== input.until) return null;
  const match = entries.find(
    (e) =>
      e.type === "postpone" &&
      e.occurred_on === input.on &&
      e.postpone_days === input.days &&
      (e.soil_moist ?? null) === input.soil_moist,
  );
  return match ?? null;
}

export interface PostponeStore<P = object> {
  getPlantForUser(id: string, userId: number): Promise<P | null>;
  /**
   * One transaction: snoozed_until = until and one postpone entry on input.on. Null when the plant is gone.
   * An identical repeat (findAppliedPostpone) writes nothing and answers with the existing entry.
   */
  postponePlantForUser(id: string, userId: number, input: PostponeInput & { until: string }): Promise<PostponeResult<P> | null>;
}

export type PostponeDeps = {
  store: PostponeStore<{ id: string }>;
  userTimezone(userId: number): Promise<string | null>;
  now?: () => Date;
};

function serverError(res: Response, label: string, error: unknown) {
  logError(label, error);
  res.status(500).json({ error: "Internal server error" });
}

/** POST /api/plants/:id/postpone. Session, then ownership (404 like every per-plant route), then input. */
export function createPostponeHandler(deps: PostponeDeps) {
  const now = deps.now ?? (() => new Date());
  return async (req: Request, res: Response) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ error: "Authentication required" });
      const owned = await requireOwnedPlant(deps.store.getPlantForUser.bind(deps.store), req.params.id, userId);
      if (!owned) return res.status(404).json(PLANT_NOT_FOUND);
      const parsed = parsePostponeInput(req.body, await deps.userTimezone(userId), now());
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      const until = addDaysToDateString(parsed.data.on, parsed.data.days);
      const result = await deps.store.postponePlantForUser(owned.id, userId, { ...parsed.data, until });
      if (!result) return res.status(404).json(PLANT_NOT_FOUND);
      res.json(result);
    } catch (error) {
      serverError(res, "Error postponing plant", error);
    }
  };
}

export type PostponeAllPlant = Pick<SchedulePlant, "last_watered_date" | "water_frequency_days" | "snoozed_until"> & { id: string };

export interface PostponeAllStore {
  getUserById(id: number): Promise<ScheduleUser>;
  getPlantsByUserId(userId: string): Promise<PostponeAllPlant[]>;
  setLastWateredForUser(ids: string[], userId: number, date: string, journal: boolean): Promise<number>;
  /**
   * One transaction: for each owned plant that, re-read under a row lock, is still `stillDue` and snoozed
   * before `until`, snoozed_until = until and one postpone entry (1 day, soil_moist NULL) on `on`.
   * Returns how many plants it snoozed.
   */
  snoozePlantsForUser(
    ids: string[],
    userId: number,
    on: string,
    until: string,
    stillDue: (plant: PostponeAllPlant) => boolean,
  ): Promise<number>;
}

/** POST /api/plants/postpone-all (behind requireAuth). Due plants come from the due rule. */
export function createPostponeAllHandler(deps: { store: PostponeAllStore; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  return async (req: Request, res: Response) => {
    try {
      const userId = req.session.userId!;
      const mode = parsePostponeAllMode(req.body);
      if (!mode.ok) return res.status(400).json({ error: mode.error });
      const at = now();
      const user = await deps.store.getUserById(userId);
      const dueIds = plantsDueForWatering(await deps.store.getPlantsByUserId(String(userId)), user, at).map((p) => p.id);
      const today = userToday(user, at);
      const count =
        mode.data === "snooze"
          ? await deps.store.snoozePlantsForUser(dueIds, userId, today, addDaysToDateString(today, 1), (p) =>
              plantsDueForWatering([p], user, at).length === 1,
            )
          : // Legacy (0.8.x app, RN app, web client): pretend the plant was watered yesterday; no journal entry.
            await deps.store.setLastWateredForUser(dueIds, userId, addDaysToDateString(today, -1), false);
      res.json({ success: true, count });
    } catch (error) {
      serverError(res, "Error postponing all plants", error);
    }
  };
}
