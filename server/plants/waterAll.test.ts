import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import { jsonBodyParser, jsonErrorHandler } from "../http";
import { addDaysToDateString } from "@shared/care/userDate";
import { inferCareEvents, recordsWatering } from "../journal/careEvents";
import { createWaterAllHandler, parseWaterAllInput, plantsToWaterOn, WATER_ALL_MAX_IDS, type WaterAllStore } from "./waterAll";

// 22:30 UTC = 01:30 next day in Moscow (the NULL-timezone default): the user's today is 2026-11-16,
// the UTC today is 2026-11-15, so the latest accepted client date is 2026-11-16.
const NOW = new Date("2026-11-15T22:30:00Z");
const T = "2026-11-16";
const day = (n: number) => addDaysToDateString(T, n);

const A = 1;
const B = 2;

type MemPlant = {
  id: string;
  user_id: string;
  water_frequency_days: number;
  last_watered_date: string;
  snoozed_until: string | null;
};
type MemEvent = { plant_id: string; type: string; occurred_on: string };

let plants: MemPlant[];
let events: MemEvent[];
let tz: string | null;

function addPlant(userId: number, over: Partial<MemPlant> = {}): MemPlant {
  const p: MemPlant = { id: randomUUID(), user_id: String(userId), water_frequency_days: 3, last_watered_date: day(-9), snoozed_until: null, ...over };
  plants.push(p);
  return p;
}

// In-memory twin of the DbStorage methods the handler uses; waterPlantsOnDate picks targets with the same plantsToWaterOn.
const store: WaterAllStore = {
  async getUserById() {
    return { timezone: tz, season_mode: "auto" };
  },
  async getPlantsByUserId(userId) {
    return plants.filter((p) => p.user_id === userId);
  },
  async setLastWateredForUser(ids, userId, date, journal) {
    let n = 0;
    for (const p of plants.filter((x) => ids.includes(x.id) && x.user_id === String(userId))) {
      if (journal) {
        if (recordsWatering(p, { last_watered_date: date })) p.snoozed_until = null;
        for (const e of inferCareEvents(p, { last_watered_date: date })) events.push({ plant_id: p.id, type: e.type, occurred_on: e.occurred_on });
      }
      p.last_watered_date = date;
      n += 1;
    }
    return n;
  },
  async waterPlantsOnDate(ids, userId, date) {
    const owned = plants.filter((x) => ids.includes(x.id) && x.user_id === String(userId)).sort((a, b) => (a.id < b.id ? -1 : 1));
    const targets = new Set(plantsToWaterOn(owned, date));
    for (const p of owned) {
      if (!targets.has(p.id)) continue;
      p.last_watered_date = date;
      p.snoozed_until = null;
      events.push({ plant_id: p.id, type: "water", occurred_on: date });
    }
    return targets.size;
  },
};

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use(jsonBodyParser);
  app.use((req, _res, next) => {
    const user = req.header("x-test-user");
    (req as any).session = user ? { userId: Number(user) } : {};
    next();
  });
  app.post("/api/plants/water-all", createWaterAllHandler({ store, now: () => NOW }));
  app.use(jsonErrorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

beforeEach(() => {
  plants = [];
  events = [];
  tz = null;
});

async function waterAll(user: number, body?: unknown) {
  const res = await fetch(base + "/api/plants/water-all", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": String(user) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function fixtureABC() {
  return {
    A: addPlant(A, { last_watered_date: day(-9) }), // overdue
    B: addPlant(A, { last_watered_date: day(-5) }), // due today (3 days ×1.5 in November = 5)
    C: addPlant(A, { last_watered_date: day(-1) }), // not due
  };
}

const eventsOf = (p: MemPlant) => events.filter((e) => e.plant_id === p.id).map((e) => [e.type, e.occurred_on]);

for (const [label, body] of [["no body", undefined], ["{}", {}]] as const) {
  test(`VAL-SRV-001: ${label} waters the server's due plants on the user's today`, async () => {
    const f = fixtureABC();
    assert.deepEqual(await waterAll(A, body), { status: 200, json: { success: true, count: 2 } });
    assert.equal(f.A.last_watered_date, T);
    assert.equal(f.B.last_watered_date, T);
    assert.equal(f.C.last_watered_date, day(-1));
    assert.deepEqual(eventsOf(f.A), [["water", T]]);
    assert.deepEqual(eventsOf(f.B), [["water", T]]);
    assert.deepEqual(eventsOf(f.C), []);
  });
}

test("VAL-SRV-002: {plant_ids, date} waters exactly the listed plants on that date, due or not", async () => {
  tz = "Pacific/Pago_Pago"; // UTC-11: the server's today is day(-1), so only the client date can give T
  const f = fixtureABC();
  assert.deepEqual(await waterAll(A, { plant_ids: [f.A.id, f.C.id], date: T }), { status: 200, json: { success: true, count: 2 } });
  assert.equal(f.A.last_watered_date, T);
  assert.equal(f.C.last_watered_date, T);
  assert.equal(f.B.last_watered_date, day(-5));
  assert.deepEqual(eventsOf(f.A), [["water", T]]);
  assert.deepEqual(eventsOf(f.C), [["water", T]]);
  assert.deepEqual(eventsOf(f.B), []);
});

test("VAL-SRV-003: foreign, unknown and malformed ids are skipped silently", async () => {
  const a = addPlant(A);
  const x = addPlant(B, { last_watered_date: day(-9) });
  const r = await waterAll(A, { plant_ids: [a.id, x.id, randomUUID(), "not-a-uuid"], date: T });
  assert.deepEqual(r, { status: 200, json: { success: true, count: 1 } });
  assert.equal(a.last_watered_date, T);
  assert.equal(x.last_watered_date, day(-9));
  assert.deepEqual(eventsOf(x), []);
});

test("VAL-SRV-004: a date never moves back; same-day and later plants are not counted", async () => {
  const a = addPlant(A, { last_watered_date: T });
  const b = addPlant(A, { last_watered_date: day(-3), snoozed_until: day(2) });
  const r = await waterAll(A, { plant_ids: [a.id, b.id], date: day(-1) });
  assert.deepEqual(r, { status: 200, json: { success: true, count: 1 } });
  assert.equal(a.last_watered_date, T);
  assert.deepEqual(eventsOf(a), []);
  assert.equal(b.last_watered_date, day(-1));
  assert.equal(b.snoozed_until, null);
  assert.deepEqual(eventsOf(b), [["water", day(-1)]]);
});

test("VAL-SRV-005: the same request again answers count 0 and writes nothing", async () => {
  const f = fixtureABC();
  const body = { plant_ids: [f.A.id, f.C.id], date: T };
  assert.equal((await waterAll(A, body)).json.count, 2);
  assert.deepEqual(await waterAll(A, body), { status: 200, json: { success: true, count: 0 } });
  assert.equal(events.length, 2);
  assert.equal(f.A.last_watered_date, T);
});

test("VAL-SRV-006: a bad body is a 400 and changes nothing; an empty list is 200 with count 0", async () => {
  const f = fixtureABC();
  const id = f.A.id;
  const bad: unknown[] = [
    { plant_ids: [id], date: "2026-11-1" },
    { plant_ids: [id], date: "16.11.2026" },
    { plant_ids: [id], date: "2026-02-30" },
    { plant_ids: [id], date: 20261116 },
    { plant_ids: [id], date: day(1) }, // UTC today + 2
    { plant_ids: id, date: T },
    { plant_ids: [id, 5], date: T },
    { plant_ids: null, date: T },
    { plant_ids: Array.from({ length: WATER_ALL_MAX_IDS + 1 }, () => id), date: T },
    { plant_ids: [id] },
    { date: T },
  ];
  for (const body of bad) {
    assert.equal((await waterAll(A, body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(f.A.last_watered_date, day(-9));
  assert.equal(events.length, 0);
  assert.deepEqual(await waterAll(A, { plant_ids: [], date: T }), { status: 200, json: { success: true, count: 0 } });
  assert.equal(events.length, 0);
});

test("parseWaterAllInput unit cases", () => {
  assert.deepEqual(parseWaterAllInput(undefined, NOW), { ok: true, data: { mode: "server" } });
  assert.deepEqual(parseWaterAllInput({}, NOW), { ok: true, data: { mode: "server" } });
  assert.deepEqual(parseWaterAllInput({ other: 1 }, NOW), { ok: true, data: { mode: "server" } });
  // The latest accepted date is UTC today + 1, whatever the user's zone.
  assert.equal(parseWaterAllInput({ plant_ids: [], date: "2026-11-16" }, NOW).ok, true);
  assert.equal(parseWaterAllInput({ plant_ids: [], date: "2026-11-17" }, NOW).ok, false);
  // No lower bound: an offline replay from long ago is still accepted (it cannot move dates back).
  assert.equal(parseWaterAllInput({ plant_ids: [], date: "2024-02-29" }, NOW).ok, true);
  assert.equal(parseWaterAllInput({ plant_ids: [], date: "2025-02-29" }, NOW).ok, false);
  const max = Array.from({ length: WATER_ALL_MAX_IDS }, () => "x");
  assert.deepEqual(parseWaterAllInput({ plant_ids: max, date: T }, NOW), { ok: true, data: { mode: "client", plant_ids: max, date: T } });
});

test("plantsToWaterOn keeps only plants whose water date moves forward", () => {
  const rows = [
    { id: "later", last_watered_date: day(1) },
    { id: "same", last_watered_date: T },
    { id: "older", last_watered_date: day(-1) },
    { id: "timestamp", last_watered_date: `${day(-2)}T10:00:00.000Z` },
    { id: "never", last_watered_date: null },
  ];
  assert.deepEqual(plantsToWaterOn(rows, T), ["older", "timestamp", "never"]);
});
