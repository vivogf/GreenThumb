// Water all (POST /api/plants/water-all). No body or {} keeps the old call: the server picks the due plants
// (server/care/schedule.ts) and the user's today (users.timezone, NULL → Moscow). The 0.9.3+ app sends
// {plant_ids, date}: the plants its own screen showed as due and the tap date, so a stale users.timezone
// or an offline replay a day later cannot change what gets watered.
import type { Request, Response } from "express";
import { addDaysToDateString } from "@shared/care/userDate";
import { snoozeDate } from "@shared/season/rule";
import { isPlantId } from "./ownership";
import { plantsDueForWatering, userToday, type SchedulePlant, type ScheduleUser } from "../care/schedule";
import { recordsWatering } from "../journal/careEvents";
import { logError } from "../logError";

export const WATER_ALL_MAX_IDS = 500;
/** The tap date may be at most this many days after the UTC today (a device zone ahead of UTC). */
export const WATER_ALL_FUTURE_DAYS = 1;

export type WaterAllInput = { mode: "server" } | { mode: "client"; plant_ids: string[]; date: string };
export type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** No body, a non-object or an object without both fields is the old call; one field alone is refused. */
export function parseWaterAllInput(body: unknown, now: Date): ParseResult<WaterAllInput> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: true, data: { mode: "server" } };
  const { plant_ids, date } = body as Record<string, unknown>;
  if (plant_ids === undefined && date === undefined) return { ok: true, data: { mode: "server" } };
  if (plant_ids === undefined || date === undefined) return { ok: false, error: "plant_ids and date: send both or neither" };
  if (!Array.isArray(plant_ids) || !plant_ids.every((id) => typeof id === "string")) {
    return { ok: false, error: "plant_ids: expected an array of strings" };
  }
  if (plant_ids.length > WATER_ALL_MAX_IDS) return { ok: false, error: `plant_ids: at most ${WATER_ALL_MAX_IDS}` };
  if (typeof date !== "string" || snoozeDate(date) !== date) return { ok: false, error: "date: expected YYYY-MM-DD" };
  const latest = addDaysToDateString(now.toISOString().slice(0, 10), WATER_ALL_FUTURE_DAYS);
  if (date > latest) return { ok: false, error: `date: at most ${WATER_ALL_FUTURE_DAYS} day after the UTC today` };
  return { ok: true, data: { mode: "client", plant_ids: plant_ids as string[], date } };
}

/**
 * Ids of the plants a watering on `date` moves forward. A plant already watered on `date` or later keeps
 * its date and gets no journal entry: a replayed or late request never moves a date back.
 */
export function plantsToWaterOn<P extends { id: string; last_watered_date: string | null }>(plants: readonly P[], date: string): string[] {
  return plants.filter((p) => recordsWatering(p, { last_watered_date: date })).map((p) => p.id);
}

export interface WaterAllStore {
  getUserById(id: number): Promise<ScheduleUser>;
  getPlantsByUserId(userId: string): Promise<(Pick<SchedulePlant, "last_watered_date" | "water_frequency_days" | "snoozed_until"> & { id: string })[]>;
  setLastWateredForUser(ids: string[], userId: number, date: string, journal: boolean): Promise<number>;
  /**
   * One transaction: locks the owned plants among `ids` in id order, then for each one plantsToWaterOn
   * picks sets last_watered_date = date, clears the snooze and writes one water entry on `date`.
   * Foreign and unknown ids are skipped. Returns how many plants it changed.
   */
  waterPlantsOnDate(ids: string[], userId: number, date: string): Promise<number>;
}

/** POST /api/plants/water-all (behind requireAuth). */
export function createWaterAllHandler(deps: { store: WaterAllStore; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  return async (req: Request, res: Response) => {
    try {
      const userId = req.session.userId!;
      const at = now();
      const input = parseWaterAllInput(req.body, at);
      if (!input.ok) return res.status(400).json({ error: input.error });
      let count: number;
      if (input.data.mode === "client") {
        // Malformed ids cannot belong to any plant; dropping them keeps Postgres from throwing on the uuid column.
        count = await deps.store.waterPlantsOnDate(input.data.plant_ids.filter(isPlantId), userId, input.data.date);
      } else {
        const user = await deps.store.getUserById(userId);
        const dueIds = plantsDueForWatering(await deps.store.getPlantsByUserId(String(userId)), user, at).map((p) => p.id);
        count = await deps.store.setLastWateredForUser(dueIds, userId, userToday(user, at), true);
      }
      res.json({ success: true, count });
    } catch (error) {
      logError("Error watering all plants", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };
}
