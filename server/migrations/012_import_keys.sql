-- Import of an export file (architecture §5, §9 Q3). Imported journal entries and timeline photos carry the
-- export_id they came from as import_key, unique per user, so a repeated import finds them instead of adding
-- a second row. Imported plants reuse plants.client_request_id ("import:<export_id>", migration 010).
-- Rows written any other way keep NULL, which the partial indexes ignore. Additive only; safe to re-run.
ALTER TABLE care_events ADD COLUMN IF NOT EXISTS import_key text;
ALTER TABLE plant_photos ADD COLUMN IF NOT EXISTS import_key text;

CREATE UNIQUE INDEX IF NOT EXISTS care_events_user_import_key_key
  ON care_events (user_id, import_key)
  WHERE import_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS plant_photos_user_import_key_key
  ON plant_photos (user_id, import_key)
  WHERE import_key IS NOT NULL;
