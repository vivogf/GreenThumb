// VAL-CROSS-003: an imported snooze keeps a plant out of the daily reminder until it ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseImportRequest } from "../import/importInput";
import { runImport, type ImportTx, type NewImportedPlant } from "../import/importRoute";
import { indexReminderData, reminderFor, type ReminderPlant, type ReminderUser } from "./reminders";

const NOW = new Date("2026-01-20T10:00:00Z"); // Berlin 11:00, today 2026-01-20
const USER: ReminderUser = { id: 7, timezone: "Europe/Berlin", season_mode: "off", notification_time: "11:00", last_notified_date: null };
const SUB = { user_id: 7, language: "ru" };

function memoryTx(rows: Array<NewImportedPlant & { id: string }>): ImportTx {
  return {
    async findPlants(ids, keys) {
      return rows
        .filter((p) => ids.includes(p.id) || keys.includes(p.client_request_id))
        .map((p) => ({ id: p.id, key: p.client_request_id, photo_url: p.photo_url }));
    },
    async insertPlant(p) {
      const row = { ...p, id: randomUUID() };
      rows.push(row);
      return { id: row.id, photo_url: row.photo_url };
    },
    async findEvents() { return []; },
    async insertEvents(list) { return list.map((e) => ({ id: randomUUID(), key: e.import_key })); },
    async findPhotos() { return []; },
  };
}

function exportFile() {
  // P and R are both overdue for water (14-day cycle, last watered Jan 1); P is snoozed until tomorrow.
  const base = { water_frequency_days: 14, last_watered_date: "2026-01-01" };
  return {
    plants: [
      { export_id: randomUUID(), name: "P", ...base, snoozed_until: "2026-01-21", events: [
        { export_id: randomUUID(), type: "postpone", occurred_on: "2026-01-20", created_at: "2026-01-20T07:00:00.123456Z", postpone_days: 1, soil_moist: false },
      ] },
      { export_id: randomUUID(), name: "R", ...base, events: [] },
    ],
  };
}

function reminder(rows: Array<NewImportedPlant & { id: string }>) {
  const plants = rows.map((r) => ({ ...r }) as unknown as ReminderPlant);
  return reminderFor(SUB, { ...indexReminderData([USER], plants), now: NOW, eligible: () => true });
}

test("after an import the reminder skips the snoozed plant, then counts it once the snooze has passed", async () => {
  const parsed = parseImportRequest(exportFile(), USER.timezone);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  const rows: Array<NewImportedPlant & { id: string }> = [];
  const result = await runImport(memoryTx(rows), USER.id, parsed.data.plants);
  assert.deepEqual(result.map((r) => r.status), ["added", "added"]);
  assert.equal(rows.find((r) => r.name === "P")?.snoozed_until, "2026-01-21");

  const first = reminder(rows);
  assert.equal(first?.count, 1);
  assert.deepEqual(first?.plants.map((p) => p.name), ["R"]);

  // A second import of the same file adds nothing and does not change the selection.
  const again = await runImport(memoryTx(rows), USER.id, parsed.data.plants);
  assert.deepEqual(again.map((r) => r.status), ["present", "present"]);
  assert.equal(reminder(rows)?.count, 1);

  rows.find((r) => r.name === "P")!.snoozed_until = "2026-01-19";
  const second = reminder(rows);
  assert.equal(second?.count, 2);
  assert.deepEqual(second?.plants.map((p) => p.name).sort(), ["P", "R"]);
});
