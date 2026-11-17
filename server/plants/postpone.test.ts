import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import { jsonBodyParser, jsonErrorHandler } from "../http";
import { addDaysToDateString } from "@shared/care/userDate";
import { inferCareEvents, recordsWatering } from "../journal/careEvents";
import type { CareEventRow } from "../journal/eventsRoute";
import {
  createPostponeAllHandler,
  createPostponeHandler,
  findAppliedPostpone,
  parsePostponeAllMode,
  parsePostponeInput,
  type PostponeAllStore,
  type PostponeStore,
} from "./postpone";

// 22:30 UTC = 01:30 next day in Moscow (the NULL-timezone default): the user's today is 2026-11-16.
const NOW = new Date("2026-11-15T22:30:00Z");
const T = "2026-11-16";
const day = (n: number) => addDaysToDateString(T, n);

const A = 1;
const B = 2;

type MemPlant = {
  id: string;
  user_id: string;
  name: string;
  water_frequency_days: number;
  last_watered_date: string;
  snoozed_until: string | null;
};

let plants: MemPlant[];
let events: CareEventRow[];
let tick: number;

function addPlant(userId: number, over: Partial<MemPlant> = {}): MemPlant {
  const p: MemPlant = {
    id: randomUUID(),
    user_id: String(userId),
    name: "p",
    water_frequency_days: 3,
    last_watered_date: day(-5), // overdue (seasonal mode auto, November in Moscow: 3 → 5 days, due T)
    snoozed_until: null,
    ...over,
  };
  plants.push(p);
  return p;
}

function insertEvent(e: Omit<CareEventRow, "id" | "created_at" | "note" | "photo_id">): CareEventRow {
  tick += 1;
  const row: CareEventRow = {
    id: randomUUID(),
    note: null,
    photo_id: null,
    created_at: new Date(Date.UTC(2026, 10, 15, 0, 0, 0, tick)).toISOString().replace("Z", "000Z"),
    ...e,
  };
  events.push(row);
  return row;
}

// In-memory twin of the DbStorage methods the two handlers use (same rules, no SQL).
const store: PostponeStore<MemPlant> & PostponeAllStore = {
  async getPlantForUser(id, userId) {
    return plants.find((p) => p.id === id && p.user_id === String(userId)) ?? null;
  },
  async postponePlantForUser(id, userId, input) {
    const plant = plants.find((p) => p.id === id && p.user_id === String(userId));
    if (!plant) return null;
    const applied = findAppliedPostpone(plant.snoozed_until, input, events.filter((e) => e.plant_id === id));
    if (applied) return { plant: { ...plant }, event: applied };
    plant.snoozed_until = input.until;
    const event = insertEvent({
      plant_id: id,
      user_id: String(userId),
      type: "postpone",
      occurred_on: input.on,
      postpone_days: input.days,
      soil_moist: input.soil_moist,
    });
    return { plant: { ...plant }, event };
  },
  async getUserById() {
    return { timezone: null, season_mode: "auto" };
  },
  async getPlantsByUserId(userId) {
    return plants.filter((p) => p.user_id === userId);
  },
  async setLastWateredForUser(ids, userId, date, journal) {
    let n = 0;
    for (const p of plants.filter((x) => ids.includes(x.id) && x.user_id === String(userId))) {
      if (journal) {
        if (recordsWatering(p, { last_watered_date: date })) p.snoozed_until = null;
        for (const e of inferCareEvents(p, { last_watered_date: date })) {
          insertEvent({ plant_id: p.id, user_id: p.user_id, type: e.type, occurred_on: e.occurred_on });
        }
      }
      p.last_watered_date = date;
      n += 1;
    }
    return n;
  },
  async snoozePlantsForUser(ids, userId, on, until, stillDue) {
    let n = 0;
    for (const p of plants.filter((x) => ids.includes(x.id) && x.user_id === String(userId))) {
      if ((p.snoozed_until ?? "") >= until || !stillDue(p)) continue;
      p.snoozed_until = until;
      insertEvent({ plant_id: p.id, user_id: p.user_id, type: "postpone", occurred_on: on, postpone_days: 1, soil_moist: null });
      n += 1;
    }
    return n;
  },
};

let server: Server;
let base: string;
let tz: string | null;

before(async () => {
  const app = express();
  app.use(jsonBodyParser);
  app.use((req, _res, next) => {
    const user = req.header("x-test-user");
    (req as any).session = user ? { userId: Number(user) } : {};
    next();
  });
  const requireAuth: express.RequestHandler = (req, res, next) => {
    if (!(req as any).session?.userId) return void res.status(401).json({ error: "Authentication required" });
    next();
  };
  app.post("/api/plants/postpone-all", requireAuth, createPostponeAllHandler({ store, now: () => NOW }));
  app.post("/api/plants/:id/postpone", createPostponeHandler({ store, userTimezone: async () => tz, now: () => NOW }));
  app.use(jsonErrorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

beforeEach(() => {
  plants = [];
  events = [];
  tick = 0;
  tz = null;
});

async function call(path: string, user: number | null, body?: unknown, raw?: string) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-test-user": String(user) } : {}) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const postpone = (id: string, user: number | null, body?: unknown, raw?: string) =>
  call(`/api/plants/${id}/postpone`, user, body, raw);

test("postpone sets snoozed_until = on + days and returns the plant with one postpone event", async () => {
  const a = addPlant(A);
  const r = await postpone(a.id, A, { days: 2, soil_moist: true, on: T });
  assert.equal(r.status, 200);
  assert.equal(r.json.plant.id, a.id);
  assert.equal(r.json.plant.snoozed_until, day(2));
  assert.equal(r.json.plant.last_watered_date, day(-5));
  assert.deepEqual(
    { type: r.json.event.type, occurred_on: r.json.event.occurred_on, postpone_days: r.json.event.postpone_days, soil_moist: r.json.event.soil_moist },
    { type: "postpone", occurred_on: T, postpone_days: 2, soil_moist: true },
  );
  assert.equal(events.length, 1);
});

test("soil_moist false, null and missing are stored as sent (missing = null)", async () => {
  const a = addPlant(A);
  const b = addPlant(A);
  const c = addPlant(A);
  assert.equal((await postpone(a.id, A, { days: 1, soil_moist: false, on: T })).json.event.soil_moist, false);
  assert.equal((await postpone(b.id, A, { days: 1, soil_moist: null, on: T })).json.event.soil_moist, null);
  assert.equal((await postpone(c.id, A, { days: 1 })).json.event.soil_moist, null);
  assert.equal(c.snoozed_until, day(1));
});

test("on: null is read like a missing on (today)", async () => {
  const p = addPlant(A);
  const r = await call(`/api/plants/${p.id}/postpone`, A, { days: 2, on: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.event.occurred_on, T);
  assert.equal(p.snoozed_until, day(2));
});

test("missing on is the user's local today, not the UTC date", async () => {
  const a = addPlant(A);
  const r = await postpone(a.id, A, { days: 1, soil_moist: false });
  assert.equal(r.json.event.occurred_on, T);
  assert.equal(r.json.plant.snoozed_until, day(1));
  tz = "America/New_York"; // 17:30 on 2026-11-15
  const r2 = await postpone(a.id, A, { days: 1, soil_moist: false });
  assert.equal(r2.json.event.occurred_on, "2026-11-15");
});

test("the tap date is kept: on = T−3 with days 2 snoozes until T−1; window edges T−7 and T+1 pass", async () => {
  const a = addPlant(A);
  const r = await postpone(a.id, A, { days: 2, soil_moist: true, on: day(-3) });
  assert.equal(r.status, 200);
  assert.equal(r.json.event.occurred_on, day(-3));
  assert.equal(r.json.plant.snoozed_until, day(-1));
  assert.equal((await postpone(a.id, A, { days: 1, on: day(-7) })).status, 200);
  assert.equal((await postpone(a.id, A, { days: 1, on: day(1) })).status, 200);
  assert.equal(a.snoozed_until, day(2));
});

test("a repeated postpone counts from the tap date, not from the previous snooze (VAL-WATER-004)", async () => {
  const a = addPlant(A, { snoozed_until: day(-2) });
  assert.equal((await postpone(a.id, A, { days: 1, soil_moist: false, on: T })).json.plant.snoozed_until, day(1));
  assert.equal((await postpone(a.id, A, { days: 2, soil_moist: true, on: T })).json.plant.snoozed_until, day(2));
  assert.equal(events.filter((e) => e.plant_id === a.id && e.type === "postpone").length, 2);
});

const postponesOf = (id: string) => events.filter((e) => e.plant_id === id && e.type === "postpone");

test("VAL-CROSS-016: an identical repeat answers 200 with the first entry and writes nothing", async () => {
  const a = addPlant(A);
  const body = { days: 2, soil_moist: true, on: T };
  const first = await postpone(a.id, A, body);
  const again = await postpone(a.id, A, body);
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.deepEqual(Object.keys(again.json).sort(), ["event", "plant"]);
  assert.deepEqual(again.json, first.json);
  assert.equal(again.json.plant.snoozed_until, day(2));
  assert.equal(postponesOf(a.id).length, 1);
});

test("VAL-CROSS-016: two identical requests in parallel write one entry and both get it", async () => {
  const a = addPlant(A);
  const body = { days: 2, soil_moist: false, on: T };
  const [r1, r2] = await Promise.all([postpone(a.id, A, body), postpone(a.id, A, body)]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  assert.equal(r1.json.event.id, r2.json.event.id);
  assert.equal(postponesOf(a.id).length, 1);
  assert.equal(a.snoozed_until, day(2));
});

test("VAL-CROSS-016 (a): other days or another soil answer on the same tap date still write an entry", async () => {
  const a = addPlant(A);
  await postpone(a.id, A, { days: 2, soil_moist: true, on: T });
  const longer = await postpone(a.id, A, { days: 3, soil_moist: true, on: T });
  assert.equal(longer.json.plant.snoozed_until, day(3));
  for (const soil_moist of [false, null]) {
    const r = await postpone(a.id, A, { days: 3, soil_moist, on: T });
    assert.equal(r.status, 200);
    assert.equal(r.json.event.soil_moist, soil_moist);
  }
  // Back to the first request: the snooze is now T+3, not T+2, so this is a new postpone again.
  const back = await postpone(a.id, A, { days: 2, soil_moist: true, on: T });
  assert.equal(back.json.plant.snoozed_until, day(2));
  assert.equal(new Set(postponesOf(a.id).map((e) => e.id)).size, 5);
});

test("VAL-CROSS-016 (b): the same request after a forward watering cleared the snooze writes a new entry", async () => {
  const a = addPlant(A);
  const body = { days: 2, soil_moist: true, on: T };
  const first = await postpone(a.id, A, body);
  await store.setLastWateredForUser([a.id], A, T, true);
  assert.equal(a.snoozed_until, null);
  const again = await postpone(a.id, A, body);
  assert.equal(again.status, 200);
  assert.notEqual(again.json.event.id, first.json.event.id);
  assert.equal(again.json.plant.snoozed_until, day(2));
  assert.equal(postponesOf(a.id).length, 2);
});

test("VAL-CROSS-016 (c): the same days and soil answer on another tap date write a new entry", async () => {
  const a = addPlant(A);
  await postpone(a.id, A, { days: 2, soil_moist: true, on: day(-1) });
  const r = await postpone(a.id, A, { days: 2, soil_moist: true, on: T });
  assert.equal(r.json.plant.snoozed_until, day(2));
  assert.deepEqual(postponesOf(a.id).map((e) => e.occurred_on), [day(-1), T]);
});

test("VAL-CROSS-016: the old shape without on is deduplicated the same way (today, missing soil = null)", async () => {
  const a = addPlant(A);
  const first = await postpone(a.id, A, { days: 2 });
  assert.equal(first.json.plant.snoozed_until, day(2));
  const again = await postpone(a.id, A, { days: 2 });
  const explicit = await postpone(a.id, A, { days: 2, soil_moist: null, on: T });
  assert.equal(again.json.event.id, first.json.event.id);
  assert.equal(explicit.json.event.id, first.json.event.id);
  assert.equal(postponesOf(a.id).length, 1);
});

test("VAL-CROSS-016: errors on an already postponed plant keep their status and change nothing", async () => {
  const a = addPlant(A);
  const b = addPlant(B);
  await postpone(a.id, A, { days: 2, soil_moist: true, on: T });
  await postpone(b.id, B, { days: 2, soil_moist: true, on: T });
  const body = { days: 2, soil_moist: true, on: T };
  assert.equal((await postpone(a.id, A, { ...body, days: 15 })).status, 400);
  assert.equal((await postpone(a.id, A, { ...body, on: day(-8) })).status, 400);
  assert.equal((await postpone(a.id, A, { ...body, on: day(2) })).status, 400);
  assert.equal((await postpone(a.id, null, body)).status, 401);
  assert.equal((await postpone(b.id, A, body)).status, 404);
  assert.equal((await postpone(randomUUID(), A, body)).status, 404);
  assert.equal(a.snoozed_until, day(2));
  assert.equal(events.length, 2);
});

test("findAppliedPostpone needs the same snooze, tap date, days and soil answer, and returns the oldest match", () => {
  const input = { days: 2, soil_moist: true, on: T, until: day(2) };
  const entry = (over: Partial<CareEventRow>): CareEventRow => ({
    id: randomUUID(), plant_id: "p", user_id: "1", type: "postpone", occurred_on: T, note: null, photo_id: null,
    created_at: "2026-11-16T08:00:00.000000Z", postpone_days: 2, soil_moist: true, ...over,
  });
  const oldest = entry({});
  const later = entry({});
  assert.equal(findAppliedPostpone(day(2), input, [oldest, later]), oldest);
  assert.equal(findAppliedPostpone(day(3), input, [oldest]), null);
  assert.equal(findAppliedPostpone(null, input, [oldest]), null);
  assert.equal(findAppliedPostpone(day(2), input, []), null);
  assert.equal(findAppliedPostpone(day(2), input, [entry({ type: "water" })]), null);
  assert.equal(findAppliedPostpone(day(2), input, [entry({ occurred_on: day(-1) })]), null);
  assert.equal(findAppliedPostpone(day(2), input, [entry({ postpone_days: 3 })]), null);
  assert.equal(findAppliedPostpone(day(2), input, [entry({ soil_moist: false })]), null);
  assert.equal(findAppliedPostpone(day(2), input, [entry({ soil_moist: null })]), null);
  const noSoil = { ...input, soil_moist: null };
  const missing = entry({ soil_moist: undefined });
  assert.equal(findAppliedPostpone(day(2), noSoil, [entry({ soil_moist: false }), missing]), missing);
});

test("invalid input is a 400 and changes nothing", async () => {
  const a = addPlant(A, { snoozed_until: null });
  const bodies: unknown[] = [
    { days: 0 }, { days: 15 }, { days: -1 }, { days: 1.5 }, { days: "2" }, { soil_moist: true },
    { days: 1, soil_moist: "yes" }, { days: 1, soil_moist: 1 },
    { days: 1, on: day(-8) }, { days: 1, on: day(2) }, { days: 1, on: "2026-13-01" }, { days: 1, on: "15.11.2026" },
    { days: 1, on: "2026-11-16T10:00:00Z" }, { days: 1, on: 20261116 },
    [], {},
  ];
  for (const body of bodies) {
    const r = await postpone(a.id, A, body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await postpone(a.id, A, undefined, "{not json")).status, 400);
  assert.equal((await postpone(a.id, A, undefined, "")).status, 400);
  assert.equal(a.snoozed_until, null);
  assert.equal(events.length, 0);
});

test("no session → 401; foreign, unknown or malformed plant → the same 404, before any validation", async () => {
  const a = addPlant(A);
  const b = addPlant(B);
  assert.equal((await postpone(a.id, null, { days: 1 })).status, 401);
  const foreign = await postpone(b.id, A, { days: 1 });
  const unknown = await postpone(randomUUID(), A, { days: 1 });
  const foreignBad = await postpone(b.id, A, { days: 99 });
  assert.equal(foreign.status, 404);
  assert.equal(foreignBad.status, 404);
  assert.deepEqual(foreign.json, unknown.json);
  assert.equal((await postpone("not-a-uuid", A, { days: 1 })).status, 404);
  assert.equal(b.snoozed_until, null);
  assert.equal(events.length, 0);
});

test("parsePostponeInput and parsePostponeAllMode unit cases", () => {
  assert.deepEqual(parsePostponeInput({ days: 14, soil_moist: true, on: T }, null, NOW), {
    ok: true,
    data: { days: 14, soil_moist: true, on: T },
  });
  assert.equal(parsePostponeInput(null, null, NOW).ok, false);
  assert.deepEqual(parsePostponeAllMode(undefined), { ok: true, data: "legacy" });
  assert.deepEqual(parsePostponeAllMode({}), { ok: true, data: "legacy" });
  assert.deepEqual(parsePostponeAllMode({ other: 1 }), { ok: true, data: "legacy" });
  assert.deepEqual(parsePostponeAllMode({ mode: "snooze" }), { ok: true, data: "snooze" });
  for (const mode of ["later", 5, null, "SNOOZE", ""]) assert.equal(parsePostponeAllMode({ mode }).ok, false);
});

function fixtureAD() {
  return {
    A: addPlant(A, { name: "A", last_watered_date: day(-9) }), // overdue
    B: addPlant(A, { name: "B", last_watered_date: day(-5) }), // due today (3 days ×1.5 in November = 5)
    C: addPlant(A, { name: "C", last_watered_date: day(-1) }), // healthy
    D: addPlant(A, { name: "D", last_watered_date: day(-9), snoozed_until: day(3) }), // snoozed into the future
    other: addPlant(B, { name: "other", last_watered_date: day(-9) }),
  };
}

test("postpone-all mode snooze snoozes only due plants to tomorrow and never fakes a watering", async () => {
  const f = fixtureAD();
  const r = await call("/api/plants/postpone-all", A, { mode: "snooze" });
  assert.deepEqual(r, { status: 200, json: { success: true, count: 2 } });
  for (const p of [f.A, f.B]) {
    assert.equal(p.snoozed_until, day(1));
    const ev = events.filter((e) => e.plant_id === p.id);
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0].type, ev[0].occurred_on, ev[0].postpone_days, ev[0].soil_moist], ["postpone", T, 1, null]);
  }
  assert.equal(f.A.last_watered_date, day(-9));
  assert.equal(f.B.last_watered_date, day(-5));
  assert.equal(f.C.snoozed_until, null);
  assert.equal(f.D.snoozed_until, day(3));
  assert.equal(f.other.snoozed_until, null);
  assert.equal(events.length, 2);
  const again = await call("/api/plants/postpone-all", A, { mode: "snooze" });
  assert.deepEqual(again.json, { success: true, count: 0 });
  assert.equal(events.length, 2);
});

for (const [label, body] of [["no body", undefined], ["{}", {}]] as const) {
  test(`legacy postpone-all with ${label} sets due plants to yesterday, no events, snooze untouched`, async () => {
    const f = fixtureAD();
    const r = await call("/api/plants/postpone-all", A, body);
    assert.deepEqual(r, { status: 200, json: { success: true, count: 2 } });
    assert.equal(f.A.last_watered_date, day(-1));
    assert.equal(f.B.last_watered_date, day(-1));
    assert.equal(f.C.last_watered_date, day(-1 ));
    assert.equal(f.D.last_watered_date, day(-9));
    assert.equal(f.D.snoozed_until, day(3));
    assert.equal(f.A.snoozed_until, null);
    assert.equal(events.length, 0);
  });
}

test("postpone-all snooze skips a plant watered between the due read and the write", async () => {
  const p = addPlant(A);
  const read = store.getPlantsByUserId;
  store.getPlantsByUserId = async (userId) => {
    const snapshot = (await read(userId)).map((x) => ({ ...x }));
    p.last_watered_date = T; // a concurrent watering commits after the handler read the due list
    return snapshot;
  };
  try {
    const r = await call("/api/plants/postpone-all", A, { mode: "snooze" });
    assert.equal(r.status, 200);
    assert.equal(r.json.count, 0);
    assert.equal(p.snoozed_until, null);
    assert.equal(events.filter((e) => e.plant_id === p.id).length, 0);
  } finally {
    store.getPlantsByUserId = read;
  }
});

test("postpone-all with an unknown mode is a 400 and changes nothing", async () => {
  const f = fixtureAD();
  for (const mode of ["later", 5]) {
    assert.equal((await call("/api/plants/postpone-all", A, { mode })).status, 400);
  }
  assert.equal(f.A.last_watered_date, day(-9));
  assert.equal(f.A.snoozed_until, null);
  assert.equal(events.length, 0);
  assert.equal((await call("/api/plants/postpone-all", null, { mode: "snooze" })).status, 401);
});
