import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  IMPORT_MAX_EVENTS,
  IMPORT_MAX_PHOTOS,
  IMPORT_MAX_PLANTS,
  matchExisting,
  parseImportPhoto,
  parseImportRequest,
  plantImportKey,
} from "./importInput";

const JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");
const PNG = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]).toString("base64");
const WEBP = "data:image/webp;base64," + Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1").toString("base64");

function plant(over: Record<string, unknown> = {}) {
  return { export_id: randomUUID(), name: "Fern", water_frequency_days: 3, last_watered_date: "2026-11-01", ...over };
}
function event(over: Record<string, unknown> = {}) {
  return { export_id: randomUUID(), type: "water", occurred_on: "2026-11-01", created_at: "2026-11-01T08:00:00.123456Z", ...over };
}
function bad(body: unknown, pattern: RegExp) {
  const r = parseImportRequest(body, null);
  assert.equal(r.ok, false, JSON.stringify(body).slice(0, 200));
  if (!r.ok) assert.match(r.error, pattern);
}

test("a full plant with every event type, snooze and created_at keeps its original values", () => {
  const types = ["water", "fertilize", "repot", "prune", "note", "postpone"];
  const events = types.map((type) =>
    event({ type, ...(type === "note" ? { note: "n" } : {}), ...(type === "postpone" ? { postpone_days: 2, soil_moist: true } : {}) }),
  );
  const p = plant({
    export_id: randomUUID().toUpperCase(),
    location: "Kitchen",
    snoozed_until: "2026-11-20",
    created_at: "2026-01-02T03:04:05.678901Z",
    species_id: "ficus-lyrata",
    species_name: "Ficus lyrata",
    notes: "x",
    fertilize_frequency_days: 30,
    last_fertilized_date: "2026-10-01",
    cover: "photos/a.jpg",
    photo_url: "data:image/jpeg;base64,AAAA",
    user_id: "999",
    client_request_id: "evil",
    photos: [{ export_id: randomUUID(), file: "photos/b.jpg" }],
    events,
  });
  const r = parseImportRequest({ plants: [p] }, "Pacific/Pago_Pago");
  assert.ok(r.ok, r.ok ? "" : r.error);
  const got = r.data.plants[0];
  assert.equal(got.export_id, (p.export_id as string).toLowerCase());
  assert.equal(got.fields.snoozed_until, "2026-11-20");
  assert.equal(got.fields.last_watered_date, "2026-11-01");
  assert.equal(got.fields.location, "Kitchen");
  assert.equal(got.fields.species_id, "ficus-lyrata");
  assert.equal(got.created_at, "2026-01-02T03:04:05.678901Z");
  assert.equal(got.has_cover, true);
  assert.equal(got.photo_ids.length, 1);
  // Ownership, idempotency and the cover never come from the body.
  assert.equal("user_id" in got.fields, false);
  assert.equal("client_request_id" in got.fields, false);
  assert.equal("photo_url" in got.fields, false);
  assert.deepEqual(got.events.map((e) => e.type), types);
  const postpone = got.events.find((e) => e.type === "postpone")!;
  assert.equal(postpone.postpone_days, 2);
  assert.equal(postpone.soil_moist, true);
  assert.equal(got.events.find((e) => e.type === "note")!.note, "n");
  assert.equal(got.events[0].occurred_on, "2026-11-01");
  assert.equal(got.events[0].created_at, "2026-11-01T08:00:00.123456Z");
  assert.equal(got.events[0].postpone_days, null);
});

test("an empty import and a plant without events, photos or cover are valid", () => {
  const r = parseImportRequest({ plants: [] }, null);
  assert.deepEqual(r, { ok: true, data: { plants: [] } });
  const r2 = parseImportRequest({ plants: [plant({ cover: null })] }, null);
  assert.ok(r2.ok);
  if (r2.ok) {
    assert.deepEqual(r2.data.plants[0].events, []);
    assert.deepEqual(r2.data.plants[0].photo_ids, []);
    assert.equal(r2.data.plants[0].has_cover, false);
    assert.equal(r2.data.plants[0].fields.snoozed_until, null);
    assert.equal(r2.data.plants[0].created_at, null);
  }
});

test("body shape errors are 400 material", () => {
  bad(null, /JSON object/);
  bad([], /JSON object/);
  bad({}, /plants/);
  bad({ plants: {} }, /plants/);
  bad({ plants: [1] }, /plants\[0\]/);
  bad({ plants: [plant({ events: {} })] }, /events/);
  bad({ plants: [plant({ photos: [{}] })] }, /photos\[0\]\.export_id/);
  bad({ plants: [plant({ cover: 5 })] }, /cover/);
});

test("plant fields are validated like POST /api/plants plus snooze and created_at", () => {
  bad({ plants: [plant({ name: "" })] }, /plants\[0\].*name/);
  bad({ plants: [plant({ water_frequency_days: 0 })] }, /water_frequency_days/);
  bad({ plants: [plant({ last_watered_date: "yesterday" })] }, /last_watered_date/);
  bad({ plants: [plant({ snoozed_until: "2026-11-20T00:00:00Z" })] }, /snoozed_until/);
  bad({ plants: [plant({ snoozed_until: "2026-02-30" })] }, /snoozed_until/);
  bad({ plants: [plant({ created_at: "2026-01-02" })] }, /created_at/);
  bad({ plants: [plant({ export_id: "not-a-uuid" })] }, /export_id/);
  bad({ plants: [plant({ export_id: undefined })] }, /export_id/);
});

test("event dates must be YYYY-MM-DD and ISO instants", () => {
  for (const occurred_on of ["2026-11-01T10:00:00Z", "01.11.2026", "2026-13-01", 20261101, undefined]) {
    bad({ plants: [plant({ events: [event({ occurred_on })] })] }, /events\[0\]\.occurred_on/);
  }
  for (const created_at of ["2026-11-01", "2026-11-01T08:00:00", "now", "2026-11-31T08:00:00Z", undefined]) {
    bad({ plants: [plant({ events: [event({ created_at })] })] }, /events\[0\]\.created_at/);
  }
  const ok = parseImportRequest({ plants: [plant({ events: [event({ created_at: "2026-11-01T11:00:00+03:00" })] })] }, null);
  assert.ok(ok.ok);
});

test("zone offsets outside Postgres' ±15:59 are 400, not a database error", () => {
  for (const created_at of ["2026-11-01T00:00:00+16:00", "2026-11-01T00:00:00-23:59"]) {
    bad({ plants: [plant({ events: [event({ created_at })] })] }, /events\[0\]\.created_at/);
    bad({ plants: [plant({ created_at })] }, /created_at/);
  }
  for (const created_at of ["2026-11-01T00:00:00+15:59", "2026-11-01T00:00:00-1500", "2026-11-01T00:00:00+05:30"]) {
    assert.ok(parseImportRequest({ plants: [plant({ created_at, events: [event({ created_at })] })] }, null).ok, created_at);
  }
});

test("a NUL character in a note or caption is 400 (Postgres text cannot hold it)", () => {
  bad({ plants: [plant({ events: [event({ type: "note", note: "a\u0000b" })] })] }, /note/);
  const r = parseImportPhoto({ plant_id: randomUUID(), export_id: randomUUID(), photo: JPEG, taken_on: "2026-03-04", caption: "a\u0000b" });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /caption/);
});

test("unknown types are 400; photo entries belong to the photo route", () => {
  bad({ plants: [plant({ events: [event({ type: "harvest" })] })] }, /events\[0\]\.type/);
  bad({ plants: [plant({ events: [event({ type: "photo" })] })] }, /api\/import\/photos/);
});

test("postpone_days 1..14 only on postpone entries; soil_moist boolean or null", () => {
  for (const postpone_days of [0, 15, 2.5, "2", null, undefined]) {
    bad({ plants: [plant({ events: [event({ type: "postpone", postpone_days })] })] }, /postpone_days/);
  }
  bad({ plants: [plant({ events: [event({ type: "postpone", postpone_days: 1, soil_moist: "yes" })] })] }, /soil_moist/);
  bad({ plants: [plant({ events: [event({ type: "water", postpone_days: 2 })] })] }, /postpone_days/);
  bad({ plants: [plant({ events: [event({ type: "water", soil_moist: true })] })] }, /soil_moist/);
  for (const d of [1, 14]) {
    assert.ok(parseImportRequest({ plants: [plant({ events: [event({ type: "postpone", postpone_days: d, soil_moist: null })] })] }, null).ok);
  }
});

test("notes: a note entry needs 1..1000 characters (code points)", () => {
  bad({ plants: [plant({ events: [event({ type: "note", note: "x".repeat(1001) })] })] }, /note/);
  bad({ plants: [plant({ events: [event({ type: "note", note: "  " })] })] }, /note/);
  bad({ plants: [plant({ events: [event({ type: "note" })] })] }, /note/);
  bad({ plants: [plant({ events: [event({ type: "water", note: 5 })] })] }, /note/);
  assert.ok(parseImportRequest({ plants: [plant({ events: [event({ type: "note", note: "🌿".repeat(1000) })] })] }, null).ok);
});

test("documented item limits: plants, events and photos per request", () => {
  const many = (n: number) => Array.from({ length: n }, () => plant());
  assert.ok(parseImportRequest({ plants: many(IMPORT_MAX_PLANTS) }, null).ok);
  bad({ plants: many(IMPORT_MAX_PLANTS + 1) }, new RegExp(`at most ${IMPORT_MAX_PLANTS} plants`));
  const evs = (n: number) => Array.from({ length: n }, () => event());
  const half = Math.ceil(IMPORT_MAX_EVENTS / 2);
  assert.ok(parseImportRequest({ plants: [plant({ events: evs(half) }), plant({ events: evs(IMPORT_MAX_EVENTS - half) })] }, null).ok);
  bad({ plants: [plant({ events: evs(half) }), plant({ events: evs(IMPORT_MAX_EVENTS - half + 1) })] }, new RegExp(`at most ${IMPORT_MAX_EVENTS} events`));
  const photos = Array.from({ length: IMPORT_MAX_PHOTOS + 1 }, () => ({ export_id: randomUUID() }));
  bad({ plants: [plant({ photos })] }, new RegExp(`at most ${IMPORT_MAX_PHOTOS} photos`));
});

test("duplicate export ids inside one request are 400", () => {
  const id = randomUUID();
  bad({ plants: [plant({ export_id: id }), plant({ export_id: id.toUpperCase() })] }, /duplicate/);
  bad({ plants: [plant({ events: [event({ export_id: id })] }), plant({ events: [event({ export_id: id })] })] }, /duplicate/);
  bad({ plants: [plant({ photos: [{ export_id: id }, { export_id: id }] })] }, /duplicate/);
});

test("plantImportKey prefixes the export id so it never equals an Idempotency-Key", () => {
  const id = randomUUID();
  assert.equal(plantImportKey(id), `import:${id}`);
  assert.doesNotMatch(plantImportKey(id), /^[A-Za-z0-9_-]{1,128}$/);
});

test("matchExisting: a server id match wins over an import key match; unmatched ids stay out", () => {
  const [a, b, c, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const m = matchExisting([a, b, c], [
    { id: other, key: a },
    { id: a, key: null },
    { id: other, key: b },
  ]);
  assert.equal(m.get(a), a);
  assert.equal(m.get(b), other);
  assert.equal(m.has(c), false);
  const keyed = matchExisting([a], [{ id: other, key: `import:${a}` }], plantImportKey);
  assert.equal(keyed.get(a), other);
});

test("photo body: timeline photo keeps taken_on, caption, created_at and its entry's ids", () => {
  const export_id = randomUUID();
  const ev = randomUUID();
  const r = parseImportPhoto({
    plant_id: randomUUID(),
    export_id: export_id.toUpperCase(),
    photo: PNG,
    taken_on: "2026-03-04",
    caption: "first leaf",
    created_at: "2026-03-04T10:00:00.000001Z",
    event: { export_id: ev, created_at: "2026-03-04T10:00:00.000002Z" },
  });
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (r.ok && r.data.kind === "timeline") {
    assert.equal(r.data.export_id, export_id);
    assert.equal(r.data.taken_on, "2026-03-04");
    assert.equal(r.data.caption, "first leaf");
    assert.equal(r.data.created_at, "2026-03-04T10:00:00.000001Z");
    assert.deepEqual(r.data.event, { export_id: ev, created_at: "2026-03-04T10:00:00.000002Z" });
    assert.equal(r.data.photo.ext, "png");
  } else assert.fail("expected a timeline photo");
  const minimal = parseImportPhoto({ plant_id: randomUUID(), export_id, photo: JPEG, taken_on: "2026-03-04" });
  assert.ok(minimal.ok && minimal.data.kind === "timeline" && minimal.data.caption === null && minimal.data.created_at === null && minimal.data.event === null);
});

test("photo body: cover takes only the photo", () => {
  const r = parseImportPhoto({ plant_id: randomUUID(), photo: JPEG, cover: true });
  assert.ok(r.ok && r.data.kind === "cover");
  for (const extra of [{ export_id: randomUUID() }, { taken_on: "2026-01-01" }, { caption: "c" }, { event: {} }]) {
    const x = parseImportPhoto({ plant_id: randomUUID(), photo: JPEG, cover: true, ...extra });
    assert.equal(x.ok, false);
  }
  assert.equal(parseImportPhoto({ plant_id: randomUUID(), photo: JPEG, cover: "yes" }).ok, false);
});

test("photo body: invalid photo, dates, caption and ids are 400", () => {
  const base = { plant_id: randomUUID(), export_id: randomUUID(), photo: JPEG, taken_on: "2026-03-04" };
  const big = "data:image/jpeg;base64," + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5 * 1024 * 1024)]).toString("base64");
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ photo: WEBP }, /photo/],
    [{ photo: "https://x/y.jpg" }, /photo/],
    [{ photo: "data:image/jpeg;base64,AAAA" }, /photo/],
    [{ photo: big }, /photo/],
    [{ taken_on: "2026-03-04T00:00:00Z" }, /taken_on/],
    [{ taken_on: undefined }, /taken_on/],
    [{ caption: "x".repeat(301) }, /caption/],
    [{ caption: 3 }, /caption/],
    [{ created_at: "2026-03-04" }, /created_at/],
    [{ export_id: "x" }, /export_id/],
    [{ export_id: undefined }, /export_id/],
    [{ event: { export_id: "x", created_at: "2026-03-04T10:00:00Z" } }, /event\.export_id/],
    [{ event: { export_id: randomUUID(), created_at: "today" } }, /event\.created_at/],
  ];
  for (const [over, pattern] of cases) {
    const r = parseImportPhoto({ ...base, ...over });
    assert.equal(r.ok, false, JSON.stringify(over).slice(0, 80));
    if (!r.ok) assert.match(r.error, pattern);
  }
  assert.ok(parseImportPhoto({ ...base, caption: "x".repeat(300) }).ok);
  assert.equal(parseImportPhoto(null).ok, false);
});
