import type { Request, Response } from "express";
import { PLANT_NOT_FOUND, requireOwnedPlant } from "../plants/ownership";
import { newPhotoLocation } from "../photos/keys";
import { removePhotoObjects, type PhotoObjectStore } from "../photos/photoChange";
import type { CareEventRow } from "../journal/eventsRoute";
import type { TimelinePhotoRow } from "../journal/photosRoute";
import { logError } from "../logError";
import {
  matchExisting,
  parseImportPhoto,
  parseImportRequest,
  plantImportKey,
  type ImportEventType,
  type ImportPlant,
  type ImportPlantFields,
} from "./importInput";

/**
 * Import of an export file (architecture §5, §9 Q1/Q3). Limits: see server/import/importInput.ts and
 * README "Import" (JSON body 12 MB, 50 plants / 2000 entries / 2000 listed photos per request, one photo
 * of at most 5 MB per photo request).
 *
 * POST /api/import {plants:[{export_id, ...plant fields, snoozed_until?, created_at?, cover?, photos?:[{export_id}],
 *   events?:[{export_id, type, occurred_on, created_at, note?, postpone_days?, soil_moist?}]}]}
 *   → 200 {plants:[{export_id, id, status, cover_needed, photos_needed:[export_id], events:[{export_id, id, status}]}],
 *          counts:{plants:{added, present}, events:{added, present}}}
 * POST /api/import/photos {plant_id, photo, cover:true} or {plant_id, export_id, photo, taken_on, caption?, created_at?,
 *   event?:{export_id, created_at}} → 201 {status:"added", ...} or 200 {status:"present", ...}
 *
 * An item is already present when the session user has a row whose server id equals its export_id
 * (same-account restore) or whose import key equals it (earlier import): plants by
 * client_request_id "import:<export_id>", entries and photos by import_key (migration 012). A plant
 * deleted after an import has no row left, so the next import creates it again. Photo entries come only
 * with their photo; a plant created here gets no inferred care entries.
 */
export type ImportStatus = "added" | "present";

export type ImportedPlantResult = {
  export_id: string;
  id: string;
  status: ImportStatus;
  cover_needed: boolean;
  photos_needed: string[];
  events: Array<{ export_id: string; id: string; status: ImportStatus }>;
};

export type NewImportedPlant = ImportPlantFields & {
  user_id: string;
  client_request_id: string;
  photo_url: string;
  created_at: string | null;
};

export type NewImportedEvent = {
  plant_id: string;
  user_id: string;
  import_key: string;
  type: ImportEventType;
  occurred_on: string;
  created_at: string;
  note: string | null;
  postpone_days: number | null;
  soil_moist: boolean | null;
};

export type KeyedRow = { id: string; key: string | null };

/** Row operations of one import transaction; every lookup is limited to the transaction's user. */
export interface ImportTx {
  /** Plants whose id is in `ids` or whose client_request_id is in `keys`. */
  findPlants(ids: string[], keys: string[]): Promise<Array<KeyedRow & { photo_url: string }>>;
  /** null when the user already has a plant with this client_request_id (concurrent import). */
  insertPlant(plant: NewImportedPlant): Promise<{ id: string; photo_url: string } | null>;
  /** Entries whose id or import_key is in `ids`. */
  findEvents(ids: string[]): Promise<KeyedRow[]>;
  /** Returns the inserted rows; a row whose import_key the user already has is skipped. */
  insertEvents(rows: NewImportedEvent[]): Promise<KeyedRow[]>;
  /** Timeline photos whose id or import_key is in `ids`. */
  findPhotos(ids: string[]): Promise<KeyedRow[]>;
}

export type NewImportedPhoto = {
  object_key: string;
  url: string;
  taken_on: string;
  caption: string | null;
  created_at: string | null;
  import_key: string;
  event: { export_id: string; created_at: string } | null;
};

export type ImportedPhotoResult =
  | { status: "added"; photo: TimelinePhotoRow; event: CareEventRow }
  | { status: "present"; id: string };

export interface ImportStore {
  withImportTx<T>(userId: number, fn: (tx: ImportTx) => Promise<T>): Promise<T>;
  getPlantForUser(id: string, userId: number): Promise<{ id: string; photo_url: string } | null>;
  /** Server id of the user's timeline photo whose id or import_key equals exportId. */
  findImportedPhoto(userId: number, exportId: string): Promise<string | null>;
  /** Photo row + its `photo` entry in one transaction; "present" when the import_key is already taken; null when the plant is gone. */
  insertImportedPhoto(plantId: string, userId: number, photo: NewImportedPhoto): Promise<ImportedPhotoResult | null>;
  /** Sets photo_url under the row lock only while it is empty; null when the plant is gone. */
  setImportedCover(plantId: string, userId: number, url: string): Promise<{ status: ImportStatus; plant: object } | null>;
}

export type ImportDeps = {
  store: ImportStore;
  userTimezone(userId: number): Promise<string | null>;
  photos(): { store: PhotoObjectStore | null; publicBaseUrl: string | null };
};

/** Creates what the user does not have yet and maps every export id to its server row. */
export async function runImport(tx: ImportTx, userId: number, plants: ImportPlant[]): Promise<ImportedPlantResult[]> {
  const uid = String(userId);
  const ids = plants.map((p) => p.export_id);
  const rows = ids.length > 0 ? await tx.findPlants(ids, ids.map(plantImportKey)) : [];
  const matched = matchExisting(ids, rows, plantImportKey);
  const coverOf = new Map(rows.map((r) => [r.id, r.photo_url]));

  const results: ImportedPlantResult[] = [];
  for (const p of plants) {
    const key = plantImportKey(p.export_id);
    let id = matched.get(p.export_id);
    let status: ImportStatus = "present";
    let photoUrl = id !== undefined ? (coverOf.get(id) ?? "") : "";
    if (id === undefined) {
      const created = await tx.insertPlant({ ...p.fields, user_id: uid, client_request_id: key, photo_url: "", created_at: p.created_at });
      if (created) {
        id = created.id;
        photoUrl = created.photo_url;
        status = "added";
      } else {
        const [winner] = await tx.findPlants([], [key]);
        if (!winner) throw new Error("Imported plant vanished after a key conflict");
        id = winner.id;
        photoUrl = winner.photo_url;
      }
    }
    results.push({ export_id: p.export_id, id, status, cover_needed: p.has_cover && !photoUrl, photos_needed: [], events: [] });
  }

  const entries = plants.flatMap((p, i) => p.events.map((e) => ({ e, plantId: results[i].id })));
  const entryIds = entries.map((x) => x.e.export_id);
  const known = entryIds.length > 0 ? matchExisting(entryIds, await tx.findEvents(entryIds)) : new Map<string, string>();
  const missing = entries.filter((x) => !known.has(x.e.export_id));
  const inserted = missing.length > 0
    ? await tx.insertEvents(missing.map(({ e, plantId }) => ({
        plant_id: plantId,
        user_id: uid,
        import_key: e.export_id,
        type: e.type,
        occurred_on: e.occurred_on,
        created_at: e.created_at,
        note: e.note,
        postpone_days: e.postpone_days,
        soil_moist: e.soil_moist,
      })))
    : [];
  const added = new Map(inserted.map((r) => [r.key, r.id]));
  // Skipped on a key conflict: a concurrent import of the same entry committed first.
  const lost = missing.map((x) => x.e.export_id).filter((id) => !added.has(id));
  const won = lost.length > 0 ? matchExisting(lost, await tx.findEvents(lost)) : new Map<string, string>();
  plants.forEach((p, i) => {
    results[i].events = p.events.map((e) => {
      const addedId = added.get(e.export_id);
      if (addedId !== undefined) return { export_id: e.export_id, id: addedId, status: "added" as const };
      const id = known.get(e.export_id) ?? won.get(e.export_id);
      if (id === undefined) throw new Error("Imported entry vanished after a key conflict");
      return { export_id: e.export_id, id, status: "present" as const };
    });
  });

  const photoIds = plants.flatMap((p) => p.photo_ids);
  const havePhotos = photoIds.length > 0 ? matchExisting(photoIds, await tx.findPhotos(photoIds)) : new Map<string, string>();
  plants.forEach((p, i) => {
    results[i].photos_needed = p.photo_ids.filter((id) => !havePhotos.has(id));
  });
  return results;
}

function count(items: Array<{ status: ImportStatus }>) {
  const added = items.filter((x) => x.status === "added").length;
  return { added, present: items.length - added };
}

function serverError(res: Response, label: string, error: unknown) {
  logError(label, error);
  res.status(500).json({ error: "Internal server error" });
}

export function createImportHandlers(deps: ImportDeps) {
  async function importData(req: Request, res: Response) {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ error: "Authentication required" });
      const parsed = parseImportRequest(req.body, await deps.userTimezone(userId));
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      const plants = await deps.store.withImportTx(userId, (tx) => runImport(tx, userId, parsed.data.plants));
      res.json({
        plants,
        counts: { plants: count(plants), events: count(plants.flatMap((p) => p.events)) },
      });
    } catch (error) {
      serverError(res, "Error importing data", error);
    }
  }

  async function importPhoto(req: Request, res: Response) {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ error: "Authentication required" });
      // Ownership before validation, so a foreign plant never leaks through a 400.
      const rawPlantId = (req.body as Record<string, unknown> | null)?.plant_id;
      const plant = typeof rawPlantId === "string"
        ? await requireOwnedPlant(deps.store.getPlantForUser.bind(deps.store), rawPlantId, userId)
        : null;
      if (!plant) return res.status(404).json(PLANT_NOT_FOUND);
      const parsed = parseImportPhoto(req.body);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      const input = parsed.data;

      if (input.kind === "cover") {
        if (plant.photo_url) return res.json({ status: "present", plant });
      } else {
        const existing = await deps.store.findImportedPhoto(userId, input.export_id);
        if (existing) return res.json({ status: "present", id: existing });
      }

      const objects = deps.photos();
      if (!objects.store || !objects.publicBaseUrl) return res.status(503).json({ error: "Photo storage unavailable" });
      const { key, url } = newPhotoLocation(input.photo.ext, objects.publicBaseUrl);
      await objects.store.put(key, input.photo.bytes, input.photo.mime);

      if (input.kind === "cover") {
        let result;
        try {
          result = await deps.store.setImportedCover(plant.id, userId, url);
        } catch (error) {
          await removePhotoObjects(objects.store, [key]);
          throw error;
        }
        if (!result) {
          await removePhotoObjects(objects.store, [key]);
          return res.status(404).json(PLANT_NOT_FOUND);
        }
        if (result.status === "present") await removePhotoObjects(objects.store, [key]);
        return res.status(result.status === "added" ? 201 : 200).json(result);
      }

      let result: ImportedPhotoResult | null;
      try {
        result = await deps.store.insertImportedPhoto(plant.id, userId, {
          object_key: key,
          url,
          taken_on: input.taken_on,
          caption: input.caption,
          created_at: input.created_at,
          import_key: input.export_id,
          event: input.event,
        });
      } catch (error) {
        await removePhotoObjects(objects.store, [key]);
        throw error;
      }
      if (!result) {
        await removePhotoObjects(objects.store, [key]);
        return res.status(404).json(PLANT_NOT_FOUND);
      }
      if (result.status === "present") {
        await removePhotoObjects(objects.store, [key]);
        return res.json(result);
      }
      res.status(201).json(result);
    } catch (error) {
      serverError(res, "Error importing photo", error);
    }
  }

  return { importData, importPhoto };
}
