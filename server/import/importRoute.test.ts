import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import { jsonBodyParser, jsonErrorHandler } from "../http";
import { createImportHandlers, type ImportStore, type ImportTx, type NewImportedPhoto } from "./importRoute";

const A = 1;
const B = 2;
const BASE = "https://greenthumb.xmpp.site";
const JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");

type PlantRow = { id: string; user_id: string; client_request_id: string | null; photo_url: string; name: string; created_at: string | null; snoozed_until: string | null; last_watered_date: string };
type EventRow = { id: string; user_id: string; plant_id: string; import_key: string | null; type: string; occurred_on: string; created_at: string; note: string | null; postpone_days: number | null; soil_moist: boolean | null; photo_id: string | null };
type PhotoRow = { id: string; user_id: string; plant_id: string; import_key: string | null; object_key: string; url: string; taken_on: string; caption: string | null; created_at: string };

let plants: PlantRow[];
let events: EventRow[];
let photos: PhotoRow[];
let objects: Map<string, Buffer>;
let deletedKeys: string[];
let storeConfigured: boolean;
let raceNextPhoto: boolean;
let raceNextCover: boolean;
let goneNextPhoto: boolean;
let calls: number;

const isUuid = (s: string) => /^[0-9a-f-]{36}$/.test(s);

function tx(uid: string): ImportTx {
  return {
    async findPlants(ids, keys) {
      return plants
        .filter((p) => p.user_id === uid && (ids.includes(p.id) || (p.client_request_id !== null && keys.includes(p.client_request_id))))
        .map((p) => ({ id: p.id, key: p.client_request_id, photo_url: p.photo_url }));
    },
    async insertPlant(p) {
      if (plants.some((x) => x.user_id === p.user_id && x.client_request_id === p.client_request_id)) return null;
      const row: PlantRow = { id: randomUUID(), user_id: p.user_id, client_request_id: p.client_request_id, photo_url: p.photo_url, name: p.name, created_at: p.created_at, snoozed_until: p.snoozed_until ?? null, last_watered_date: p.last_watered_date };
      plants.push(row);
      return { id: row.id, photo_url: row.photo_url };
    },
    async findEvents(ids) {
      return events
        .filter((e) => e.user_id === uid && (ids.includes(e.id) || (e.import_key !== null && ids.includes(e.import_key))))
        .map((e) => ({ id: e.id, key: e.import_key }));
    },
    async insertEvents(rows) {
      const out: { id: string; key: string | null }[] = [];
      for (const r of rows) {
        assert.equal(r.user_id, uid);
        if (events.some((e) => e.user_id === r.user_id && e.import_key === r.import_key)) continue;
        const row: EventRow = { id: randomUUID(), photo_id: null, ...r };
        events.push(row);
        out.push({ id: row.id, key: row.import_key });
      }
      return out;
    },
    async findPhotos(ids) {
      return photos
        .filter((p) => p.user_id === uid && (ids.includes(p.id) || (p.import_key !== null && ids.includes(p.import_key))))
        .map((p) => ({ id: p.id, key: p.import_key }));
    },
  };
}

const store: ImportStore = {
  async withImportTx(userId, fn) {
    calls += 1;
    return fn(tx(String(userId)));
  },
  async getPlantForUser(id, userId) {
    const p = plants.find((x) => x.id === id && x.user_id === String(userId));
    return p ? { id: p.id, photo_url: p.photo_url } : null;
  },
  async findImportedPhoto(userId, exportId) {
    const p = photos.find((x) => x.user_id === String(userId) && (x.id === exportId || x.import_key === exportId));
    return p ? p.id : null;
  },
  async insertImportedPhoto(plantId, userId, p: NewImportedPhoto) {
    const uid = String(userId);
    if (goneNextPhoto) {
      goneNextPhoto = false;
      return null;
    }
    const existing = photos.find((x) => x.user_id === uid && x.import_key === p.import_key);
    if (existing || raceNextPhoto) {
      raceNextPhoto = false;
      return { status: "present", id: existing?.id ?? randomUUID() };
    }
    const row: PhotoRow = { id: randomUUID(), user_id: uid, plant_id: plantId, import_key: p.import_key, object_key: p.object_key, url: p.url, taken_on: p.taken_on, caption: p.caption, created_at: p.created_at ?? "2026-11-17T00:00:00.000000Z" };
    photos.push(row);
    const ev: EventRow = { id: randomUUID(), user_id: uid, plant_id: plantId, import_key: p.event?.export_id ?? null, type: "photo", occurred_on: p.taken_on, created_at: p.event?.created_at ?? row.created_at, note: null, postpone_days: null, soil_moist: null, photo_id: row.id };
    events.push(ev);
    const { id, url, taken_on, caption, created_at } = row;
    return { status: "added", photo: { id, url, taken_on, caption, created_at }, event: { id: ev.id, plant_id: plantId, user_id: uid, type: "photo", occurred_on: ev.occurred_on, note: null, photo_id: row.id, created_at: ev.created_at } };
  },
  async setImportedCover(plantId, userId, url) {
    const p = plants.find((x) => x.id === plantId && x.user_id === String(userId));
    if (!p) return null;
    if (p.photo_url !== "" || raceNextCover) {
      raceNextCover = false;
      return { status: "present", plant: p };
    }
    p.photo_url = url;
    return { status: "added", plant: p };
  },
};

const objectStore = {
  async put(key: string, bytes: Buffer) { objects.set(key, bytes); },
  async deleteMany(keys: string[]) { for (const k of keys) { objects.delete(k); deletedKeys.push(k); } },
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
  const h = createImportHandlers({
    store,
    userTimezone: async () => null,
    photos: () => (storeConfigured ? { store: objectStore, publicBaseUrl: BASE } : { store: null, publicBaseUrl: null }),
  });
  app.post("/api/import", h.importData);
  app.post("/api/import/photos", h.importPhoto);
  app.use(jsonErrorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

beforeEach(() => {
  plants = [];
  events = [];
  photos = [];
  objects = new Map();
  deletedKeys = [];
  storeConfigured = true;
  raceNextPhoto = false;
  raceNextCover = false;
  goneNextPhoto = false;
  calls = 0;
});

async function call(path: string, user: number | null, body: unknown, raw?: string) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-test-user": String(user) } : {}) },
    body: raw ?? JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function fileOf() {
  const p1 = randomUUID();
  const p2 = randomUUID();
  return {
    p1,
    p2,
    body: {
      plants: [
        {
          export_id: p1,
          name: "Fern",
          water_frequency_days: 3,
          last_watered_date: "2026-11-10",
          snoozed_until: "2026-11-19",
          created_at: "2026-01-02T03:04:05.000001Z",
          cover: "photos/c1.jpg",
          photos: [{ export_id: randomUUID() }, { export_id: randomUUID() }],
          events: [
            { export_id: randomUUID(), type: "water", occurred_on: "2026-11-10", created_at: "2026-11-10T08:00:00.000001Z" },
            { export_id: randomUUID(), type: "note", occurred_on: "2026-11-10", created_at: "2026-11-10T08:00:00.000002Z", note: "same day" },
            { export_id: randomUUID(), type: "postpone", occurred_on: "2026-11-17", created_at: "2026-11-17T09:00:00.000000Z", postpone_days: 2, soil_moist: true },
          ],
        },
        { export_id: p2, name: "Cactus", water_frequency_days: 14, last_watered_date: "2026-10-01", cover: null, events: [] },
      ],
    },
  };
}

test("both routes need a session: 401 and nothing changes", async () => {
  const { body } = fileOf();
  assert.equal((await call("/api/import", null, body)).status, 401);
  assert.equal((await call("/api/import/photos", null, { plant_id: randomUUID(), photo: JPEG, cover: true })).status, 401);
  assert.equal(calls, 0);
  assert.equal(plants.length + events.length + photos.length + objects.size, 0);
});

test("first import adds every plant and entry with the original values and returns the id mapping", async () => {
  const { body, p1, p2 } = fileOf();
  const r = await call("/api/import", A, body);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.counts, { plants: { added: 2, present: 0 }, events: { added: 3, present: 0 } });
  const [m1, m2] = r.json.plants;
  assert.equal(m1.export_id, p1);
  assert.equal(m2.export_id, p2);
  assert.equal(m1.status, "added");
  assert.ok(plants.some((p) => p.id === m1.id && p.user_id === "1" && p.client_request_id === `import:${p1}`));
  assert.equal(m1.cover_needed, true);
  assert.equal(m2.cover_needed, false);
  assert.deepEqual(m1.photos_needed, body.plants[0].photos!.map((p) => p.export_id));
  assert.deepEqual(m2.photos_needed, []);
  assert.deepEqual(m1.events.map((e: any) => e.status), ["added", "added", "added"]);
  const stored = plants.find((p) => p.id === m1.id)!;
  assert.equal(stored.snoozed_until, "2026-11-19");
  assert.equal(stored.created_at, "2026-01-02T03:04:05.000001Z");
  assert.equal(stored.photo_url, "");
  // Exactly the given entries, with their dates; no inferred care entries.
  assert.equal(events.length, 3);
  for (const e of body.plants[0].events) {
    const row = events.find((x) => x.import_key === e.export_id)!;
    assert.equal(row.plant_id, m1.id);
    assert.equal(row.user_id, "1");
    assert.equal(row.occurred_on, e.occurred_on);
    assert.equal(row.created_at, e.created_at);
    assert.equal(row.type, e.type);
    assert.equal(m1.events.find((x: any) => x.export_id === e.export_id).id, row.id);
  }
  const pp = events.find((x) => x.type === "postpone")!;
  assert.equal(pp.postpone_days, 2);
  assert.equal(pp.soil_moist, true);
});

test("the same request twice creates rows once; the second answer says already present with the same ids", async () => {
  const { body } = fileOf();
  const first = await call("/api/import", A, body);
  const counts = [plants.length, events.length];
  const second = await call("/api/import", A, body);
  assert.equal(second.status, 200);
  assert.deepEqual([plants.length, events.length], counts);
  assert.deepEqual(second.json.counts, { plants: { added: 0, present: 2 }, events: { added: 0, present: 3 } });
  assert.deepEqual(second.json.plants.map((p: any) => p.id), first.json.plants.map((p: any) => p.id));
  assert.deepEqual(second.json.plants[0].events.map((e: any) => e.id), first.json.plants[0].events.map((e: any) => e.id));
});

test("import keys are per user: the same file in A and in B adds rows for each; user_id in the body is ignored", async () => {
  const { body } = fileOf();
  (body.plants[0] as any).user_id = "2";
  (body.plants[0].events[0] as any).user_id = "2";
  await call("/api/import", A, body);
  const r = await call("/api/import", B, body);
  assert.deepEqual(r.json.counts, { plants: { added: 2, present: 0 }, events: { added: 3, present: 0 } });
  assert.equal(plants.filter((p) => p.user_id === "1").length, 2);
  assert.equal(plants.filter((p) => p.user_id === "2").length, 2);
  assert.equal(events.filter((e) => e.user_id === "1").length, 3);
  assert.equal(events.filter((e) => e.user_id === "2").length, 3);
});

test("same-account restore: rows whose server id equals the export id are already present", async () => {
  const { body } = fileOf();
  const first = await call("/api/import", A, body);
  // An export of A carries A's server ids as export ids.
  const exported = structuredClone(body);
  exported.plants[0].export_id = first.json.plants[0].id;
  exported.plants[1].export_id = first.json.plants[1].id;
  exported.plants[0].events.forEach((e: any, i: number) => (e.export_id = first.json.plants[0].events[i].id));
  const counts = [plants.length, events.length];
  const r = await call("/api/import", A, exported);
  assert.deepEqual(r.json.counts, { plants: { added: 0, present: 2 }, events: { added: 0, present: 3 } });
  assert.deepEqual([plants.length, events.length], counts);
  assert.equal(r.json.plants[0].id, first.json.plants[0].id);
  // ...but the same file in B adds everything there.
  const rb = await call("/api/import", B, exported);
  assert.deepEqual(rb.json.counts, { plants: { added: 2, present: 0 }, events: { added: 3, present: 0 } });
});

test("a plant deleted after an import is re-created with its entries and counts as added", async () => {
  const { body, p1 } = fileOf();
  const first = await call("/api/import", A, body);
  const gone = first.json.plants[0].id;
  plants = plants.filter((p) => p.id !== gone);
  events = events.filter((e) => e.plant_id !== gone);
  const r = await call("/api/import", A, body);
  assert.equal(r.status, 200);
  assert.equal(r.json.plants[0].export_id, p1);
  assert.equal(r.json.plants[0].status, "added");
  assert.notEqual(r.json.plants[0].id, gone);
  assert.equal(r.json.plants[1].status, "present");
  assert.deepEqual(r.json.counts, { plants: { added: 1, present: 1 }, events: { added: 3, present: 0 } });
  assert.equal(plants.length, 2);
});

test("an entry chunk for an already present plant lands on that plant", async () => {
  const { body } = fileOf();
  const first = await call("/api/import", A, body);
  const more = structuredClone(body);
  more.plants = [more.plants[0]];
  more.plants[0].events = [{ export_id: randomUUID(), type: "fertilize", occurred_on: "2026-09-01", created_at: "2026-09-01T00:00:00Z" }];
  const r = await call("/api/import", A, more);
  assert.equal(r.json.plants[0].status, "present");
  assert.equal(r.json.plants[0].events[0].status, "added");
  assert.equal(events.find((e) => e.type === "fertilize")!.plant_id, first.json.plants[0].id);
});

test("a key conflict from a concurrent identical request counts as already present", async () => {
  const { body } = fileOf();
  await call("/api/import", A, body);
  // Simulate the race: the lookup misses, the insert then hits the unique key.
  const realFind = store.withImportTx;
  store.withImportTx = async (userId, fn) => realFind(userId, (t) => fn({ ...t, findPlants: async (ids, keys) => (keys.length > 0 && ids.length > 0 ? [] : t.findPlants(ids, keys)), findEvents: async (ids) => ((t as any).__second ? t.findEvents(ids) : (((t as any).__second = true), [])) }));
  try {
    const r = await call("/api/import", A, body);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.counts, { plants: { added: 0, present: 2 }, events: { added: 0, present: 3 } });
    assert.equal(plants.length, 2);
    assert.equal(events.length, 3);
  } finally {
    store.withImportTx = realFind;
  }
});

test("photos_needed lists only photos the account does not have yet; cover_needed follows the plant's cover", async () => {
  const { body } = fileOf();
  const first = await call("/api/import", A, body);
  const plantId = first.json.plants[0].id;
  const [ph1] = first.json.plants[0].photos_needed;
  const up = await call("/api/import/photos", A, { plant_id: plantId, export_id: ph1, photo: JPEG, taken_on: "2026-11-01" });
  assert.equal(up.status, 201);
  const cov = await call("/api/import/photos", A, { plant_id: plantId, photo: JPEG, cover: true });
  assert.equal(cov.status, 201);
  const r = await call("/api/import", A, body);
  assert.deepEqual(r.json.plants[0].photos_needed, [body.plants[0].photos![1].export_id]);
  assert.equal(r.json.plants[0].cover_needed, false);
});

test("validation errors are 400 and create nothing", async () => {
  const { body } = fileOf();
  const broken = structuredClone(body);
  (broken.plants[1] as any).events = [{ export_id: randomUUID(), type: "harvest", occurred_on: "2026-01-01", created_at: "2026-01-01T00:00:00Z" }];
  const r = await call("/api/import", A, broken);
  assert.equal(r.status, 400);
  assert.match(r.json.error, /plants\[1\]\.events\[0\]\.type/);
  assert.equal(calls, 0);
  assert.equal(plants.length + events.length, 0);
  const malformed = await call("/api/import", A, null, "{not json");
  assert.equal(malformed.status, 400);
});

test("a body over the 12 MB JSON limit is 413 Request body too large", async () => {
  const huge = JSON.stringify({ plants: [], pad: "x".repeat(12 * 1024 * 1024 + 10) });
  const r = await call("/api/import", A, null, huge);
  assert.equal(r.status, 413);
  assert.deepEqual(r.json, { error: "Request body too large" });
  assert.equal(calls, 0);
});

test("photo import: original taken_on, caption, created_at and entry ids; a repeat stores no second object", async () => {
  const { body } = fileOf();
  const plantId = (await call("/api/import", A, body)).json.plants[0].id;
  const exportId = randomUUID();
  const ev = randomUUID();
  const req = { plant_id: plantId, export_id: exportId, photo: JPEG, taken_on: "2026-03-04", caption: "first", created_at: "2026-03-04T10:00:00.000001Z", event: { export_id: ev, created_at: "2026-03-04T10:00:00.000002Z" } };
  const r = await call("/api/import/photos", A, req);
  assert.equal(r.status, 201);
  assert.equal(r.json.status, "added");
  assert.equal(r.json.photo.taken_on, "2026-03-04");
  assert.equal(r.json.photo.caption, "first");
  assert.equal(r.json.photo.created_at, "2026-03-04T10:00:00.000001Z");
  assert.match(r.json.photo.url, /^https:\/\/greenthumb\.xmpp\.site\/photos\/[0-9a-f-]{36}\.jpg$/);
  assert.equal(r.json.event.type, "photo");
  assert.equal(r.json.event.created_at, "2026-03-04T10:00:00.000002Z");
  assert.equal(events.find((e) => e.type === "photo")!.import_key, ev);
  assert.equal(photos[0].import_key, exportId);
  assert.equal(objects.size, 1);
  const again = await call("/api/import/photos", A, req);
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { status: "present", id: r.json.photo.id });
  assert.equal(objects.size, 1);
  assert.equal(photos.length, 1);
  // Same-account restore: the photo's own server id is already present too.
  const own = await call("/api/import/photos", A, { ...req, export_id: r.json.photo.id });
  assert.deepEqual(own.json, { status: "present", id: r.json.photo.id });
  assert.equal(objects.size, 1);
});

test("photo import race: a key conflict at insert removes the uploaded object at once", async () => {
  const { body } = fileOf();
  const plantId = (await call("/api/import", A, body)).json.plants[0].id;
  raceNextPhoto = true;
  const r = await call("/api/import/photos", A, { plant_id: plantId, export_id: randomUUID(), photo: JPEG, taken_on: "2026-03-04" });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "present");
  assert.equal(objects.size, 0);
  assert.equal(deletedKeys.length, 1);
});

test("photo import for a plant deleted during the upload is 404 and removes the uploaded object", async () => {
  const { body } = fileOf();
  const plantId = (await call("/api/import", A, body)).json.plants[0].id;
  goneNextPhoto = true;
  const r = await call("/api/import/photos", A, { plant_id: plantId, export_id: randomUUID(), photo: JPEG, taken_on: "2026-03-04" });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { error: "Plant not found" });
  assert.equal(objects.size, 0);
  assert.equal(deletedKeys.length, 1);
});

test("cover import sets photo_url once; a repeat or a plant that has a cover uploads nothing", async () => {
  const { body } = fileOf();
  const plantId = (await call("/api/import", A, body)).json.plants[0].id;
  const r = await call("/api/import/photos", A, { plant_id: plantId, photo: JPEG, cover: true });
  assert.equal(r.status, 201);
  assert.equal(r.json.status, "added");
  const url = plants.find((p) => p.id === plantId)!.photo_url;
  assert.match(url, /^https:\/\/greenthumb\.xmpp\.site\/photos\/[0-9a-f-]{36}\.jpg$/);
  assert.equal(r.json.plant.photo_url, url);
  assert.equal(objects.size, 1);
  const again = await call("/api/import/photos", A, { plant_id: plantId, photo: JPEG, cover: true });
  assert.equal(again.status, 200);
  assert.equal(again.json.status, "present");
  assert.equal(objects.size, 1);
  assert.equal(plants.find((p) => p.id === plantId)!.photo_url, url);
  // Lost race under the row lock: the fresh object goes again.
  const other = (await call("/api/import", A, fileOf().body)).json.plants[0].id;
  raceNextCover = true;
  const lost = await call("/api/import/photos", A, { plant_id: other, photo: JPEG, cover: true });
  assert.equal(lost.json.status, "present");
  assert.equal(objects.size, 1);
});

test("photo import for a foreign, missing or malformed plant is 404 and stores nothing, before validation", async () => {
  const { body } = fileOf();
  const plantA = (await call("/api/import", A, body)).json.plants[0].id;
  for (const plant_id of [plantA, randomUUID(), "nope", undefined]) {
    const r = await call("/api/import/photos", B, { plant_id, export_id: randomUUID(), photo: JPEG, taken_on: "2026-01-01" });
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: "Plant not found" });
    const bad = await call("/api/import/photos", B, { plant_id, photo: "bad" });
    assert.equal(bad.status, 404);
  }
  assert.equal(objects.size, 0);
  assert.equal(photos.length, 0);
});

test("photo import validation errors are 400 with no object; unconfigured storage is 503", async () => {
  const { body } = fileOf();
  const plantId = (await call("/api/import", A, body)).json.plants[0].id;
  for (const over of [{ photo: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" }, { taken_on: "2026/01/01" }, { caption: "x".repeat(301) }]) {
    const r = await call("/api/import/photos", A, { plant_id: plantId, export_id: randomUUID(), photo: JPEG, taken_on: "2026-01-01", ...over });
    assert.equal(r.status, 400);
    assert.equal(typeof r.json.error, "string");
  }
  assert.equal(objects.size, 0);
  storeConfigured = false;
  const r = await call("/api/import/photos", A, { plant_id: plantId, export_id: randomUUID(), photo: JPEG, taken_on: "2026-01-01" });
  assert.equal(r.status, 503);
  assert.equal(photos.length, 0);
});
