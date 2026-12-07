import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";

// DbStorage.waterPlantsOnDate against a real Postgres (the in-memory twin in waterAll.test.ts cannot
// check the SQL). Runs only when GT_TEST_PG_URL names a throwaway database, for example one made with
// `docker exec gt-staging-pg createdb -U postgres gt_test_094`; the database name must contain "test".
// The database needs the real schema, copied from the migrated staging database (never drizzle-kit push):
// `docker exec gt-staging-pg sh -c 'pg_dump -U postgres --schema-only --no-owner --no-privileges greenthumb_staging | psql -U postgres -q -d gt_test_094'`.
// The test deletes its own users, plants and journal rows at the end.

const url = process.env.GT_TEST_PG_URL;
const skip = !url && "GT_TEST_PG_URL is not set (a throwaway Postgres database for this test)";

let admin: ReturnType<typeof postgres>;
let water: (ids: string[], userId: number, date: string) => Promise<number>;
const userIds: number[] = [];

before(async () => {
  if (!url) return;
  const dbName = new URL(url).pathname.slice(1);
  if (!/test/i.test(dbName)) throw new Error(`GT_TEST_PG_URL must name a throwaway test database, got "${dbName}"`);
  // idle_timeout lets storage.ts's own client close its sockets, so the test process can exit.
  const withIdle = new URL(url);
  withIdle.searchParams.set("idle_timeout", "1");
  process.env.DATABASE_URL = withIdle.toString();
  admin = postgres(url, { max: 1, idle_timeout: 1, onnotice: () => {} });
  // The real schema, not a hand-made copy: a copy drifts and hides constraint errors.
  const [{ ready }] = await admin`SELECT to_regclass('public.care_events') IS NOT NULL AS ready`;
  if (!ready) throw new Error("GT_TEST_PG_URL has no GreenThumb schema: load it first (see the comment at the top)");
  const { storage } = await import("../storage");
  water = (ids, userId, date) => storage.waterPlantsOnDate(ids, userId, date);
});

after(async () => {
  if (!url) return;
  const owners = userIds.map(String);
  if (owners.length > 0) {
    // care_events go with their plants (ON DELETE CASCADE); deleted explicitly too, in case of a looser schema.
    await admin`DELETE FROM care_events WHERE user_id IN ${admin(owners)}`;
    await admin`DELETE FROM plants WHERE user_id IN ${admin(owners)}`;
    await admin`DELETE FROM users WHERE id IN ${admin(userIds)}`;
  }
  await admin?.end({ timeout: 1 });
});

async function seedUser(): Promise<number> {
  const [{ id }] = await admin`INSERT INTO users (name, recovery_key_hash) VALUES ('pg-test', ${createHash("sha256").update(randomUUID()).digest("hex")}) RETURNING id`;
  userIds.push(id);
  return id;
}

async function seedPlant(userId: number, lastWatered: string, snoozedUntil: string | null = null): Promise<string> {
  const [{ id }] = await admin`
    INSERT INTO plants (user_id, name, location, photo_url, water_frequency_days, last_watered_date, snoozed_until)
    VALUES (${String(userId)}, 'p', 'l', '', 7, ${lastWatered}, ${snoozedUntil}) RETURNING id`;
  return id;
}

async function plant(id: string) {
  const [row] = await admin`SELECT last_watered_date, snoozed_until FROM plants WHERE id = ${id}`;
  return row;
}

async function waterEvents(plantId: string) {
  return await admin`SELECT user_id, to_char(occurred_on, 'YYYY-MM-DD') AS occurred_on FROM care_events WHERE plant_id = ${plantId} AND type = 'water' ORDER BY created_at`;
}

test("waterPlantsOnDate on Postgres: own listed plants only, never backwards, repeat is 0, one water entry each", { skip }, async () => {
  const me = await seedUser();
  const other = await seedUser();
  const due = await seedPlant(me, "2026-12-01", "2026-12-09");
  const alsoDue = await seedPlant(me, "2026-11-20");
  const newer = await seedPlant(me, "2026-12-08");
  const notListed = await seedPlant(me, "2026-12-01");
  const foreign = await seedPlant(other, "2026-12-01");
  const unknown = randomUUID();

  const count = await water([due, alsoDue, newer, foreign, unknown], me, "2026-12-07");
  assert.equal(count, 2, "only the two own plants whose date moves forward");

  assert.deepEqual(await plant(due), { last_watered_date: "2026-12-07", snoozed_until: null }, "watered and the snooze cleared");
  assert.deepEqual(await plant(alsoDue), { last_watered_date: "2026-12-07", snoozed_until: null });
  assert.equal((await plant(newer)).last_watered_date, "2026-12-08", "a later date is not moved back");
  assert.equal((await plant(notListed)).last_watered_date, "2026-12-01", "an own plant not in the list stays");
  assert.equal((await plant(foreign)).last_watered_date, "2026-12-01", "another user's plant stays");

  assert.deepEqual([...await waterEvents(due)], [{ user_id: String(me), occurred_on: "2026-12-07" }]);
  assert.deepEqual([...await waterEvents(alsoDue)], [{ user_id: String(me), occurred_on: "2026-12-07" }]);
  for (const id of [newer, notListed, foreign]) assert.equal((await waterEvents(id)).length, 0, `no journal entry for ${id}`);

  assert.equal(await water([due, alsoDue, newer, foreign, unknown], me, "2026-12-07"), 0, "a repeat changes nothing");
  assert.equal((await waterEvents(due)).length, 1, "a repeat writes no second entry");
  assert.equal(await water([], me, "2026-12-07"), 0, "an empty list is 0");
});
