# Local staging (0.9)

Local staging keeps test traffic away from production. Its data is disposable. Production, its database, its R2 buckets and its VPS are off-limits for staging tests.

## Services

| Service | Container / process | Address |
|---|---|---|
| PostgreSQL 17 | `gt-staging-pg` | `127.0.0.1:5442` |
| MinIO photo storage | `gt-staging-minio` | `127.0.0.1:9100` (console: `127.0.0.1:9101`) |
| GreenThumb dev server | `server/index-dev.ts` | `127.0.0.1:5100` |

Start the two containers and check their health:

```bash
docker start gt-staging-pg gt-staging-minio
pg_isready -h 127.0.0.1 -p 5442
curl -sf http://127.0.0.1:9100/minio/health/live
```

Start the server in its own terminal. It reads the staging environment file outside the repository; do not print or commit that file.

```bash
cd /Users/ray/Proj/GreenThumbPWA && node \
  --env-file=/Users/ray/.greenthumb-staging/agent.env \
  --import tsx server/index-dev.ts > /tmp/gt-staging-server.log 2>&1
```

For live FCM, Pl@ntNet or OpenAI checks, the mission environment can additionally load owner keys through `--env-file-if-exists`. Treat owner keys only as an optional file outside the repo; never commit it, and never print its contents.

Check the server:

```bash
curl -sf http://127.0.0.1:5100/api/health
```

A healthy answer looks like `{"ok":true,"db":true,"revision":"dev"}`.

Stop the server first, then the containers when they are no longer needed:

```bash
lsof -nP -ti tcp:5100 -sTCP:LISTEN | xargs kill
docker stop gt-staging-pg gt-staging-minio
```

The containers may stay running between sessions. After a Docker restart, start them again with `docker start`.

## Photo storage and R2_ENDPOINT

On staging, `R2_ENDPOINT` points at local MinIO: `http://127.0.0.1:9100`. The server then writes photo objects to the staging bucket instead of Cloudflare R2.

On production, `R2_ENDPOINT` stays unset. The server derives the R2 endpoint from `R2_ACCOUNT_ID`, as documented in [docs/deploy-0.9.md](deploy-0.9.md). Do not copy the staging endpoint into production.

## Migrations on staging

Never use `npm run db:push` or `scripts/ops/migrate.mjs` on staging. The migration runner is for production and can read production-like local environment values.

Apply a migration file with `psql`, then record it in `schema_migrations`. Example for `012_import_keys.sql`:

```bash
cd /Users/ray/Proj/GreenThumbPWA
URL=$(grep '^DATABASE_URL=' /Users/ray/.greenthumb-staging/agent.env | cut -d= -f2-)
case "$URL" in *@127.0.0.1:5442/greenthumb_staging) ;; *) echo "BAD DATABASE_URL"; exit 1;; esac
psql -X -q -v ON_ERROR_STOP=1 --single-transaction "$URL" -f server/migrations/012_import_keys.sql
psql -X -q -v ON_ERROR_STOP=1 "$URL" -c "insert into schema_migrations(name) values ('012_import_keys.sql') on conflict do nothing"
```

For a new migration, substitute its file name in both commands. Migration files must be additive, guarded and safe to re-run. The migration files are deltas; rebuilding a completely empty staging database is a separate operator bootstrap, not part of normal development.

## Resetting staging data

Use the smallest reset that does the job, and only while nobody else is using staging.

1. **One test account** — delete it through the app or through `DELETE /api/auth/account` with that account's session. This keeps other accounts and the schema.
2. **All rows, keep the schema** — truncate the data tables and keep `schema_migrations`:

```bash
docker exec gt-staging-pg psql -U postgres -d greenthumb_staging -v ON_ERROR_STOP=1 \
  -c "truncate table care_events, plant_photos, plants, api_usage, user_achievements, expo_push_subscriptions, fcm_push_subscriptions, push_subscriptions, session, users restart identity cascade"
```

This invalidates every staging session and recovery key file. Create fresh test accounts afterwards. MinIO objects are not removed by SQL; if a clean photo store is needed, remove the staging bucket objects separately through the MinIO console at `http://127.0.0.1:9101`.

3. **Full rebuild** — only for a broken or intentionally empty database. Rebuild it with the operator bootstrap sequence, then re-apply and record the migrations. Never run `drizzle-kit push` against an existing staging database.

## Android app against staging

The Android emulator reaches the Mac as `10.0.2.2`. Build a debug APK with the staging base URL override:

```bash
cd /Users/ray/Proj/GreenThumbMobile-0.9/kmp
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
./gradlew --console=plain :androidApp:assembleDebug -PgtBaseUrl=http://10.0.2.2:5100
```

`-PgtBaseUrl=http://10.0.2.2:5100` affects debug builds only. Without it, and in every release build, the app talks to production. Install and account procedures are documented in the mobile repo in `kmp/README.md`, section “Local staging”. A staging APK must stay on emulators, not on the owner's phone.

Stored photo URLs can contain `http://10.0.2.2:5100` for emulator use. When opening the same object from the Mac, replace that host with `127.0.0.1:5100`.
