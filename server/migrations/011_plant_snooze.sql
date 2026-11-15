-- Smart watering (architecture §3.1). A plant can be snoozed until a calendar date (same text
-- YYYY-MM-DD form as last_watered_date), and the care journal gets a `postpone` entry carrying the
-- number of days (1–14) and the "soil still moist?" answer (NULL = no answer). Additive only; existing
-- rows keep NULL in every new column. Safe to re-run: a second run changes nothing.
ALTER TABLE plants ADD COLUMN IF NOT EXISTS snoozed_until text;
ALTER TABLE care_events ADD COLUMN IF NOT EXISTS postpone_days integer;
ALTER TABLE care_events ADD COLUMN IF NOT EXISTS soil_moist boolean;

DO $$
DECLARE
  c record;
BEGIN
  -- Widen the type CHECK under its own name. Every older type CHECK (the one that lists 'photo' but not
  -- 'postpone') is replaced, so a database where that constraint carries another name is covered too.
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'care_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%''photo''%'
      AND pg_get_constraintdef(oid) NOT LIKE '%''postpone''%'
  LOOP
    EXECUTE format('ALTER TABLE care_events DROP CONSTRAINT %I', c.conname);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'care_events'::regclass AND conname = 'care_events_type_check') THEN
    ALTER TABLE care_events ADD CONSTRAINT care_events_type_check
      CHECK (type IN ('water', 'fertilize', 'repot', 'prune', 'note', 'photo', 'postpone'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'care_events'::regclass AND conname = 'care_events_postpone_days_check') THEN
    ALTER TABLE care_events ADD CONSTRAINT care_events_postpone_days_check
      CHECK (postpone_days BETWEEN 1 AND 14);
  END IF;

  -- postpone_days is set exactly on postpone entries; soil_moist may be set only there.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'care_events'::regclass AND conname = 'care_events_postpone_fields_check') THEN
    ALTER TABLE care_events ADD CONSTRAINT care_events_postpone_fields_check
      CHECK ((type = 'postpone' AND postpone_days IS NOT NULL)
          OR (type <> 'postpone' AND postpone_days IS NULL AND soil_moist IS NULL));
  END IF;
END $$;
