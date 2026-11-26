import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

// Account deletion under real lock contention. The cascade opens with lockPushLogout, whose
// SET LOCAL lock_timeout = '3s' covers every later lock wait of the transaction, so a
// concurrent transaction holding the users row longer than 3 s used to fail the deletion
// with 55P03. This runs against a throwaway Postgres cluster in a temp dir that listens
// only on a Unix socket (listen_addresses=''): no TCP port, no shared database touched.

const hasPostgres = spawnSync("initdb", ["--version"]).status === 0;
let dir = "";
let admin: ReturnType<typeof postgres>;
let cascade: (userId: number) => ReturnType<typeof import("../storage").deleteAccountCascadeOn>;

function pg(args: string[]) {
  const r = spawnSync("pg_ctl", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`pg_ctl ${args[0]} failed: ${r.stderr}`);
}

before(async () => {
  if (!hasPostgres) return;
  dir = mkdtempSync(join(tmpdir(), "gt-delete-lock-"));
  const init = spawnSync("initdb", ["-D", join(dir, "data"), "-U", "gt", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr}`);
  pg(["-D", join(dir, "data"), "-o", `-c listen_addresses='' -k ${dir} -c fsync=off`, "-l", join(dir, "log"), "-w", "start"]);
  admin = postgres({ host: dir, user: "gt", database: "postgres", onnotice: () => {} });
  // Only the columns the cascade touches.
  await admin.unsafe(`
    CREATE TABLE users (id serial PRIMARY KEY);
    CREATE TABLE api_usage (day text, user_id text, kind text, count integer, PRIMARY KEY (day, user_id, kind));
    CREATE TABLE care_events (user_id text);
    CREATE TABLE user_achievements (user_id text);
    CREATE TABLE plant_photos (user_id text, object_key text);
    CREATE TABLE plants (user_id text, photo_url text);
    CREATE TABLE push_subscriptions (user_id integer);
    CREATE TABLE expo_push_subscriptions (user_id integer);
    CREATE TABLE fcm_push_subscriptions (user_id integer);
    CREATE TABLE session (sid text PRIMARY KEY, sess json, expire timestamp);
  `);
  // The production cascade, run on a drizzle instance over the socket (storage.ts's own client
  // is built from DATABASE_URL, which cannot name a Unix socket; it never connects here).
  const { deleteAccountCascadeOn } = await import("../storage");
  const db = drizzle(admin);
  cascade = (userId) => deleteAccountCascadeOn(db, userId);
});

after(async () => {
  if (!hasPostgres) return;
  await admin?.end({ timeout: 1 });
  pg(["-D", join(dir, "data"), "-m", "immediate", "stop"]);
  rmSync(dir, { recursive: true, force: true });
});

async function seedUser(): Promise<number> {
  const [{ id }] = await admin`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await admin`INSERT INTO plants (user_id, photo_url) VALUES (${String(id)}, ${null})`;
  await admin`INSERT INTO push_subscriptions (user_id) VALUES (${id})`;
  await admin`INSERT INTO session (sid, sess, expire) VALUES (${"s" + id}, ${JSON.stringify({ userId: String(id) })}::json, now() + interval '1 day')`;
  return id;
}

/** Holds the users row for `ms` in another connection, the way a concurrent recovery-key commit does. */
async function holdUserRow(id: number, ms: number): Promise<{ released: Promise<unknown> }> {
  let locked!: () => void;
  const acquired = new Promise<void>((resolve) => { locked = resolve; });
  const done = admin.begin(async (tx) => {
    await tx`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
    locked();
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await acquired;
  // Wrapped: an async function returning the bare promise would wait for the release.
  return { released: done };
}

test("account deletion survives a users-row lock held longer than the 3 s lock_timeout", { skip: !hasPostgres && "initdb not installed" }, async () => {
  const id = await seedUser();
  const { released } = await holdUserRow(id, 4000);
  const started = Date.now();
  const deleted = await cascade(id);
  const elapsed = Date.now() - started;
  await released;
  assert.ok(elapsed >= 3000, `the deletion really waited past the 3 s lock_timeout (${elapsed} ms)`);
  assert.deepEqual(deleted.photo_urls, [null]);
  const [{ users }] = await admin`SELECT count(*)::int AS users FROM users WHERE id = ${id}`;
  const [{ subs }] = await admin`SELECT count(*)::int AS subs FROM push_subscriptions WHERE user_id = ${id}`;
  const [{ sessions }] = await admin`SELECT count(*)::int AS sessions FROM session WHERE sess->>'userId' = ${String(id)}`;
  assert.deepEqual({ users, subs, sessions }, { users: 0, subs: 0, sessions: 0 }, "the retried cascade deleted everything");
});

test("a lock held past every retry still fails with lock contention and deletes nothing", { skip: !hasPostgres && "initdb not installed" }, async () => {
  const id = await seedUser();
  const { released } = await holdUserRow(id, 7500);
  await assert.rejects(cascade(id), (err: any) => err.code === "55P03");
  await released;
  const [{ users }] = await admin`SELECT count(*)::int AS users FROM users WHERE id = ${id}`;
  const [{ plants }] = await admin`SELECT count(*)::int AS plants FROM plants WHERE user_id = ${String(id)}`;
  assert.deepEqual({ users, plants }, { users: 1, plants: 1 }, "no partial deletion");
});
