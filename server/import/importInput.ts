import { parsePlantCreate, type PlantCreate } from "../plants/plantInput";
import { parsePhotoDataUrl, type ParsedPhoto } from "../photos/dataUrl";
import { CARE_EVENT_TYPES, NOTE_MAX_CHARS, type CareEventType, type ParseResult } from "../journal/careEvents";
import { CAPTION_MAX_CHARS } from "../journal/photoInput";

/**
 * Input rules of POST /api/import and POST /api/import/photos (architecture §5, §9 Q1/Q3).
 *
 * Limits per request (also in README "Import"): the JSON body is at most 12 MB (server/http.ts, 413
 * "Request body too large"), at most IMPORT_MAX_PLANTS plants, IMPORT_MAX_EVENTS entries in total and
 * IMPORT_MAX_PHOTOS listed photos; one photo per /api/import/photos request, at most MAX_PHOTO_BYTES
 * (5 MB) decoded, JPEG or PNG. Anything over a limit is a 400 and nothing from that request is written.
 */
export const IMPORT_MAX_PLANTS = 50;
export const IMPORT_MAX_EVENTS = 2000;
export const IMPORT_MAX_PHOTOS = 2000;

export type ImportEventType = Exclude<CareEventType, "photo">;

export type ImportEvent = {
  export_id: string;
  type: ImportEventType;
  occurred_on: string;
  created_at: string;
  note: string | null;
  postpone_days: number | null;
  soil_moist: boolean | null;
};

export type ImportPlantFields = Omit<PlantCreate, "photo_url"> & { snoozed_until: string | null };

export type ImportPlant = {
  export_id: string;
  fields: ImportPlantFields;
  created_at: string | null;
  has_cover: boolean;
  photo_ids: string[];
  events: ImportEvent[];
};

export type ImportRequest = { plants: ImportPlant[] };

export type ImportPhotoInput =
  | { kind: "cover"; photo: ParsedPhoto }
  | {
      kind: "timeline";
      photo: ParsedPhoto;
      export_id: string;
      taken_on: string;
      caption: string | null;
      created_at: string | null;
      event: { export_id: string; created_at: string } | null;
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// An instant: date, time and a zone (Z or an offset), so Postgres stores the same moment everywhere.
// Postgres accepts offsets only up to ±15:59.
const INSTANT = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:0\d|1[0-5]):?[0-5]\d)$/;

const IMPORT_EVENT_TYPES = new Set<string>(CARE_EVENT_TYPES.filter((t) => t !== "photo"));

function isRealDate(value: string): boolean {
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function isInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = INSTANT.exec(value);
  return !!m && isRealDate(m[1]) && !Number.isNaN(new Date(value).getTime());
}

/** Export ids are the source account's server ids (uuid); compared in lower case. */
function exportId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.toLowerCase();
  return UUID.test(id) ? id : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The plants.client_request_id of an imported plant. The colon keeps it apart from any Idempotency-Key. */
export function plantImportKey(id: string): string {
  return `import:${id}`;
}

/**
 * export id → server id of the account's existing row: the row whose server id equals the export id
 * (same-account restore) wins over the row whose key equals keyOf(export id) (an earlier import).
 * `rows` must already be limited to the importing user.
 */
export function matchExisting(
  exportIds: string[],
  rows: Array<{ id: string; key: string | null }>,
  keyOf: (id: string) => string = (id) => id,
): Map<string, string> {
  const byId = new Set(rows.map((r) => r.id));
  const byKey = new Map<string, string>();
  for (const r of rows) if (r.key !== null && !byKey.has(r.key)) byKey.set(r.key, r.id);
  const out = new Map<string, string>();
  for (const id of exportIds) {
    if (byId.has(id)) out.set(id, id);
    else {
      const hit = byKey.get(keyOf(id));
      if (hit !== undefined) out.set(id, hit);
    }
  }
  return out;
}

function parseEvent(raw: unknown, at: string): ParseResult<ImportEvent> {
  if (!isObject(raw)) return { ok: false, error: `${at}: expected an object` };
  const id = exportId(raw.export_id);
  if (!id) return { ok: false, error: `${at}.export_id: expected a uuid` };
  const type = raw.type;
  if (type === "photo") {
    return { ok: false, error: `${at}.type: photo entries are imported with their photo (POST /api/import/photos)` };
  }
  if (typeof type !== "string" || !IMPORT_EVENT_TYPES.has(type)) {
    return { ok: false, error: `${at}.type: expected one of ${Array.from(IMPORT_EVENT_TYPES).join(", ")}` };
  }
  if (typeof raw.occurred_on !== "string" || !isRealDate(raw.occurred_on)) {
    return { ok: false, error: `${at}.occurred_on: expected YYYY-MM-DD` };
  }
  if (!isInstant(raw.created_at)) {
    return { ok: false, error: `${at}.created_at: expected an ISO date-time with a zone` };
  }
  let note: string | null = null;
  if (typeof raw.note === "string") {
    // Code points, to match Postgres char_length in the table's CHECK.
    if (Array.from(raw.note).length > NOTE_MAX_CHARS) return { ok: false, error: `${at}.note: at most ${NOTE_MAX_CHARS} characters` };
    if (raw.note.includes("\u0000")) return { ok: false, error: `${at}.note: must not contain NUL` };
    note = raw.note;
  } else if (raw.note !== undefined && raw.note !== null) {
    return { ok: false, error: `${at}.note: must be a string` };
  }
  if (type === "note" && (note === null || note.trim().length === 0)) {
    return { ok: false, error: `${at}.note: a note entry needs text` };
  }
  let postponeDays: number | null = null;
  let soilMoist: boolean | null = null;
  if (type === "postpone") {
    const d = raw.postpone_days;
    if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 14) {
      return { ok: false, error: `${at}.postpone_days: integer 1..14` };
    }
    postponeDays = d;
    if (raw.soil_moist !== undefined && raw.soil_moist !== null && typeof raw.soil_moist !== "boolean") {
      return { ok: false, error: `${at}.soil_moist: true, false or null` };
    }
    soilMoist = typeof raw.soil_moist === "boolean" ? raw.soil_moist : null;
  } else {
    if (raw.postpone_days !== undefined && raw.postpone_days !== null) {
      return { ok: false, error: `${at}.postpone_days: only on postpone entries` };
    }
    if (raw.soil_moist !== undefined && raw.soil_moist !== null) {
      return { ok: false, error: `${at}.soil_moist: only on postpone entries` };
    }
  }
  return {
    ok: true,
    data: { export_id: id, type: type as ImportEventType, occurred_on: raw.occurred_on, created_at: raw.created_at, note, postpone_days: postponeDays, soil_moist: soilMoist },
  };
}

function parsePlant(raw: unknown, at: string, timezone: string | null | undefined): ParseResult<ImportPlant> {
  if (!isObject(raw)) return { ok: false, error: `${at}: expected an object` };
  const id = exportId(raw.export_id);
  if (!id) return { ok: false, error: `${at}.export_id: expected a uuid` };
  const { events: rawEvents, photos: rawPhotos, cover, snoozed_until, created_at, photo_url: _ignored, ...plantBody } = raw;
  const parsed = parsePlantCreate(plantBody, timezone);
  if (!parsed.ok) return { ok: false, error: `${at}: ${parsed.error}` };
  const { photo_url: _cover, ...fields } = parsed.data;

  if (snoozed_until !== undefined && snoozed_until !== null && (typeof snoozed_until !== "string" || !isRealDate(snoozed_until))) {
    return { ok: false, error: `${at}.snoozed_until: expected YYYY-MM-DD or null` };
  }
  if (created_at !== undefined && created_at !== null && !isInstant(created_at)) {
    return { ok: false, error: `${at}.created_at: expected an ISO date-time with a zone` };
  }
  if (cover !== undefined && cover !== null && typeof cover !== "string") {
    return { ok: false, error: `${at}.cover: expected a file name or null` };
  }

  if (rawEvents !== undefined && !Array.isArray(rawEvents)) return { ok: false, error: `${at}.events: expected an array` };
  const events: ImportEvent[] = [];
  const eventList: unknown[] = rawEvents ?? [];
  for (let i = 0; i < eventList.length; i++) {
    const r = parseEvent(eventList[i], `${at}.events[${i}]`);
    if (!r.ok) return r;
    events.push(r.data);
  }

  if (rawPhotos !== undefined && !Array.isArray(rawPhotos)) return { ok: false, error: `${at}.photos: expected an array` };
  const photoIds: string[] = [];
  const photoList: unknown[] = rawPhotos ?? [];
  for (let i = 0; i < photoList.length; i++) {
    const p = photoList[i];
    const pid = isObject(p) ? exportId(p.export_id) : null;
    if (!pid) return { ok: false, error: `${at}.photos[${i}].export_id: expected a uuid` };
    photoIds.push(pid);
  }

  return {
    ok: true,
    data: {
      export_id: id,
      fields: { ...fields, snoozed_until: (snoozed_until as string | null | undefined) ?? null },
      created_at: (created_at as string | null | undefined) ?? null,
      has_cover: typeof cover === "string" && cover.length > 0,
      photo_ids: photoIds,
      events,
    },
  };
}

function firstDuplicate(ids: string[]): string | null {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return null;
}

/** Validates a POST /api/import body. Care dates follow POST /api/plants (user timezone for datetimes). */
export function parseImportRequest(body: unknown, timezone: string | null | undefined): ParseResult<ImportRequest> {
  if (!isObject(body)) return { ok: false, error: "Expected a JSON object" };
  if (!Array.isArray(body.plants)) return { ok: false, error: "plants: expected an array" };
  if (body.plants.length > IMPORT_MAX_PLANTS) {
    return { ok: false, error: `plants: at most ${IMPORT_MAX_PLANTS} plants per request` };
  }
  // Counted before parsing, so an oversized batch is refused without walking it.
  let eventCount = 0;
  let photoCount = 0;
  for (const p of body.plants) {
    if (isObject(p) && Array.isArray(p.events)) eventCount += p.events.length;
    if (isObject(p) && Array.isArray(p.photos)) photoCount += p.photos.length;
  }
  if (eventCount > IMPORT_MAX_EVENTS) return { ok: false, error: `events: at most ${IMPORT_MAX_EVENTS} events per request` };
  if (photoCount > IMPORT_MAX_PHOTOS) return { ok: false, error: `photos: at most ${IMPORT_MAX_PHOTOS} photos per request` };

  const plants: ImportPlant[] = [];
  for (let i = 0; i < body.plants.length; i++) {
    const r = parsePlant(body.plants[i], `plants[${i}]`, timezone);
    if (!r.ok) return r;
    plants.push(r.data);
  }
  const dup =
    firstDuplicate(plants.map((p) => p.export_id)) ??
    firstDuplicate(plants.flatMap((p) => p.events.map((e) => e.export_id))) ??
    firstDuplicate(plants.flatMap((p) => p.photo_ids));
  if (dup) return { ok: false, error: `duplicate export_id ${dup} in one request` };
  return { ok: true, data: { plants } };
}

/** JPEG or PNG data URL of at most MAX_PHOTO_BYTES (the export writes JPEG files). */
function parseImportImage(value: unknown): ParsedPhoto | null {
  const photo = parsePhotoDataUrl(value);
  return photo && (photo.mime === "image/jpeg" || photo.mime === "image/png") ? photo : null;
}

const INVALID_IMPORT_PHOTO = "photo: expected a JPEG or PNG data URL of at most 5 MB";

/** Validates a POST /api/import/photos body except plant_id (the route checks ownership first). */
export function parseImportPhoto(body: unknown): ParseResult<ImportPhotoInput> {
  if (!isObject(body)) return { ok: false, error: "Expected a JSON object" };
  const photo = parseImportImage(body.photo);
  if (!photo) return { ok: false, error: INVALID_IMPORT_PHOTO };
  if (body.cover !== undefined && typeof body.cover !== "boolean") return { ok: false, error: "cover: expected true or false" };
  if (body.cover === true) {
    for (const field of ["export_id", "taken_on", "caption", "created_at", "event"]) {
      if (body[field] !== undefined) return { ok: false, error: `${field}: a cover takes only plant_id and photo` };
    }
    return { ok: true, data: { kind: "cover", photo } };
  }
  const id = exportId(body.export_id);
  if (!id) return { ok: false, error: "export_id: expected a uuid" };
  if (typeof body.taken_on !== "string" || !isRealDate(body.taken_on)) return { ok: false, error: "taken_on: expected YYYY-MM-DD" };
  let caption: string | null = null;
  if (typeof body.caption === "string") {
    if (Array.from(body.caption).length > CAPTION_MAX_CHARS) return { ok: false, error: `caption: at most ${CAPTION_MAX_CHARS} characters` };
    if (body.caption.includes("\u0000")) return { ok: false, error: "caption: must not contain NUL" };
    caption = body.caption === "" ? null : body.caption;
  } else if (body.caption !== undefined && body.caption !== null) {
    return { ok: false, error: "caption: must be a string" };
  }
  if (body.created_at !== undefined && body.created_at !== null && !isInstant(body.created_at)) {
    return { ok: false, error: "created_at: expected an ISO date-time with a zone" };
  }
  let event: { export_id: string; created_at: string } | null = null;
  if (body.event !== undefined && body.event !== null) {
    if (!isObject(body.event)) return { ok: false, error: "event: expected an object" };
    const eid = exportId(body.event.export_id);
    if (!eid) return { ok: false, error: "event.export_id: expected a uuid" };
    if (!isInstant(body.event.created_at)) return { ok: false, error: "event.created_at: expected an ISO date-time with a zone" };
    event = { export_id: eid, created_at: body.event.created_at };
  }
  return {
    ok: true,
    data: {
      kind: "timeline",
      photo,
      export_id: id,
      taken_on: body.taken_on,
      caption,
      created_at: (body.created_at as string | null | undefined) ?? null,
      event,
    },
  };
}
