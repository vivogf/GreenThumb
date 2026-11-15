import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Migration 011: plants.snoozed_until and the postpone journal entry (architecture §3.1).
const DIR = join(import.meta.dirname, "..", "migrations");

function sql(): string {
  const file = readdirSync(DIR).find((f) => f.startsWith("011_") && f.endsWith(".sql"));
  assert.ok(file, "migration 011 exists");
  return readFileSync(join(DIR, file), "utf8").replace(/--.*$/gm, "");
}

test("011 adds nullable columns idempotently, snoozed_until as text like last_watered_date", () => {
  const s = sql();
  assert.match(s, /ALTER TABLE plants ADD COLUMN IF NOT EXISTS snoozed_until text;/i);
  assert.match(s, /ALTER TABLE care_events ADD COLUMN IF NOT EXISTS postpone_days integer;/i);
  assert.match(s, /ALTER TABLE care_events ADD COLUMN IF NOT EXISTS soil_moist boolean;/i);
  assert.doesNotMatch(s, /NOT NULL DEFAULT|SET NOT NULL/i);
});

test("011 widens the type CHECK with all six old types plus postpone, under the same name", () => {
  const s = sql();
  assert.match(
    s,
    /ADD CONSTRAINT care_events_type_check\s+CHECK \(type IN \('water', 'fertilize', 'repot', 'prune', 'note', 'photo', 'postpone'\)\)/i,
  );
  // Each ADD CONSTRAINT is guarded, so a second run is a no-op.
  const adds = s.match(/ADD CONSTRAINT/gi)?.length ?? 0;
  const guards = s.match(/IF NOT EXISTS \(SELECT 1 FROM pg_constraint/gi)?.length ?? 0;
  assert.equal(adds, guards);
  // The only DROP is the old type CHECK, chosen as the one without 'postpone'.
  assert.equal(s.match(/\bDROP\b/gi)?.length, 1);
  assert.match(s, /NOT LIKE '%''postpone''%'/);
});

test("011 limits postpone_days to 1..14 and ties the fields to the postpone type", () => {
  const s = sql();
  assert.match(s, /care_events_postpone_days_check\s+CHECK \(postpone_days BETWEEN 1 AND 14\)/i);
  assert.match(s, /care_events_postpone_fields_check/i);
});

test("011 does not rewrite rows or drop tables, columns or indexes", () => {
  const s = sql();
  for (const word of [/\bUPDATE\b/i, /\bDELETE\b/i, /DROP (TABLE|COLUMN|INDEX)/i, /CONCURRENTLY/i, /RENAME/i]) assert.doesNotMatch(s, word);
});
