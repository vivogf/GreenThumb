import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Migration 012: per-user import keys for care_events and plant_photos (architecture §5, §9 Q3).
const DIR = join(import.meta.dirname, "..", "migrations");

function sql(): string {
  const file = readdirSync(DIR).find((f) => f.startsWith("012_") && f.endsWith(".sql"));
  assert.ok(file, "migration 012 exists");
  return readFileSync(join(DIR, file), "utf8").replace(/--.*$/gm, "");
}

test("012 adds nullable import_key columns to care_events and plant_photos idempotently", () => {
  const s = sql();
  assert.match(s, /ALTER TABLE care_events ADD COLUMN IF NOT EXISTS import_key text;/i);
  assert.match(s, /ALTER TABLE plant_photos ADD COLUMN IF NOT EXISTS import_key text;/i);
  assert.doesNotMatch(s, /import_key text NOT NULL|SET NOT NULL|DEFAULT/i);
});

test("012 makes (user_id, import_key) unique per table only where a key is set", () => {
  const s = sql();
  assert.match(
    s,
    /CREATE UNIQUE INDEX IF NOT EXISTS care_events_user_import_key_key\s+ON care_events \(user_id, import_key\)\s+WHERE import_key IS NOT NULL;/i,
  );
  assert.match(
    s,
    /CREATE UNIQUE INDEX IF NOT EXISTS plant_photos_user_import_key_key\s+ON plant_photos \(user_id, import_key\)\s+WHERE import_key IS NOT NULL;/i,
  );
});

test("012 does not rewrite, drop or rename anything", () => {
  const s = sql();
  for (const word of [/\bDROP\b/i, /\bUPDATE\b/i, /\bDELETE\b/i, /RENAME/i, /CONCURRENTLY/i, /ALTER COLUMN/i]) assert.doesNotMatch(s, word);
});
