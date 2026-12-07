<p align="center">
  <img src="client/public/icon-512.png" alt="GreenThumb" width="128" height="128" />
</p>

<h1 align="center">GreenThumb</h1>

<p align="center">
  A PWA and API for tracking watering and care of houseplants
</p>

<p align="center">
  <a href="https://greenthumb.xmpp.site">greenthumb.xmpp.site</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node-22-339933?logo=nodedotjs&logoColor=white" alt="Node 22" />
  <img src="https://img.shields.io/badge/TypeScript-5.6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.6" />
  <img src="https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white" alt="Express 4" />
  <img src="https://img.shields.io/badge/PostgreSQL-Neon-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL / Neon" />
  <img src="https://img.shields.io/badge/PWA-5A0FC8?logo=pwa&logoColor=white" alt="PWA" />
</p>

---

## What is GreenThumb?

GreenThumb helps you remember to water your flowers and take care of them: add a plant, set watering, fertilizing, repotting and pruning intervals — and the app will remind you when it is time.

The project consists of two parts:

- **Web PWA** (React + Vite) — installs onto a phone straight from the browser, works offline, sends push notifications;
- **API** (Express) — the backend for the PWA and for the Kotlin Multiplatform mobile app.

## Mobile app

The project also includes a native Android app built with Kotlin Multiplatform and Compose. It works with this same API: plant photos, care schedules (watering, fertilizing, repotting, pruning), daily reminders at the hour you choose, and sign-in with a recovery key — no email, no analytics.

Source: [github.com/vivogf/greenthumb-mobile](https://github.com/vivogf/greenthumb-mobile)

<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/vivogf/greenthumb-mobile/main/docs/store-graphics/01-hero.png" width="160" alt="Overview"><br><sub>Overview</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/vivogf/greenthumb-mobile/main/docs/store-graphics/02-collection.png" width="160" alt="Collection"><br><sub>Collection</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/vivogf/greenthumb-mobile/main/docs/store-graphics/03-care.png" width="160" alt="Care schedules"><br><sub>Care schedules</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/vivogf/greenthumb-mobile/main/docs/store-graphics/04-reminders.png" width="160" alt="Reminders"><br><sub>Reminders</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/vivogf/greenthumb-mobile/main/docs/store-graphics/05-privacy.png" width="160" alt="Privacy"><br><sub>Privacy</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/vivogf/greenthumb-mobile/main/docs/store-graphics/06-add-plant.png" width="160" alt="Add a plant"><br><sub>Add a plant</sub></td>
  </tr>
</table>

## Features

- **Watering tracker** — visual statuses (overdue / due today / in N days), sorted by urgency
- **Advanced care** — fertilizing, repotting and pruning with configurable intervals
- **Push reminders** — Web Push, FCM (mobile app), Expo Push (legacy); the reminder time is chosen by the user
- **Plant photos** — upload with auto-compression to ~800×800
- **Anonymous auth** — no email or password; sign in with a recovery key (UUID) generated when the account is created
- **Account deletion** — right in the app, with cascading data removal
- **PWA** — installable as an app on Android/iOS/Desktop
- **Russian and English** — automatic language detection, warm dark theme synced with system settings

## Server changes in 0.9

The 0.9 server API is additive and stays compatible with the store app (0.8.x), the legacy React Native client, and the current web client. The main server-side changes are:

- **Smart watering** — a nullable `plants.snoozed_until` date, `POST /api/plants/:id/postpone`, and an opt-in `{"mode":"snooze"}` body for `POST /api/plants/postpone-all`. Without that body, postpone-all keeps the pre-0.9 behavior. Journal `postpone` entries are returned only when the client asks for them with `?include=postpone`; old clients never see the new event type. A recorded forward watering clears the snooze.
- **Export/import** — `POST /api/import` and `POST /api/import/photos` restore exported plants, journal entries and photos with their original dates. Per-user import keys make repeated or interrupted imports idempotent.
- **Languages** — push subscriptions, diagnosis and species identification accept the app's language codes. A missing push language keeps the old `ru` default; a present but unknown code falls back to `en`. Pl@ntNet receives its own supported language code; Korean is the only app language mapped to English because Pl@ntNet does not support it.
- **Auth and push hardening** — logout removes push rows only for the caller's client kind (the bundled web client sends `{"client":"web"}`; an unmarked app logout removes Expo+FCM rows). Login answers only after the session row is saved. Subscribe, logout and account deletion serialize on per-account database locks with bounded waits; logout and deletion retry lock contention. One device token belongs to one account. Web-push endpoints are restricted to known browser push services; invalid rows stored before this validation are skipped, not deleted. Account deletion never returns raw database text.
- **Photo storage configuration** — `R2_ENDPOINT` is an optional override for non-production S3-compatible storage. Production leaves it unset, so the endpoint is derived from `R2_ACCOUNT_ID` as before.

Schema migrations added in 0.9 are additive: `011_plant_snooze.sql` and `012_import_keys.sql`. Production deployment notes are in [docs/deploy-0.9.md](docs/deploy-0.9.md).

## Architecture

```mermaid
flowchart LR
    PWA["Web PWA<br/>React + Vite"]
    KMP["Mobile app<br/>Kotlin Multiplatform (Android)"]
    API["Express API<br/>sessions + recovery key"]
    DB[("Neon PostgreSQL")]
    CRON["Cron (hourly)<br/>POST /api/push/check-plants"]
    WP["Web Push (VAPID)"]
    FCM["FCM HTTP v1"]
    EXPO["Expo Push (legacy)"]

    PWA --> API
    KMP --> API
    API --> DB
    CRON --> API
    API --> WP
    API --> FCM
    API --> EXPO
```

- **Sessions** — `express-session` + the `session` table (connect-pg-simple), `httpOnly` cookie, extended on activity (rolling, 30 days)
- **DB schema** — Drizzle ORM, `shared/schema.ts` (shared by client and server): `users`, `plants`, `push_subscriptions`, `expo_push_subscriptions`, `fcm_push_subscriptions`
- **Photos** — new uploads go to object storage when R2 is configured; `photo_url` then holds the public object URL. Rows written before that may still hold base64 data URLs.

## API

All routes live under the `/api` prefix; unknown routes return `404`. Authentication is session-based via the cookie issued when signing in with a recovery key.

| Method | Path | Purpose | Auth |
|-------|------|------------|-------------|
| POST | `/api/auth/create-anonymous` | Create an anonymous account, return a recovery key | none |
| POST | `/api/auth/login-recovery` | Sign in with a recovery key | none |
| GET | `/api/auth/me` | Current user | session |
| POST | `/api/auth/logout` | End the session | session |
| POST | `/api/auth/regenerate-recovery-key` | Generate a new recovery key | session |
| PATCH | `/api/auth/update-notification-time` | Reminder time (whole hours only; minutes are normalized to `:00`) | session |
| PATCH | `/api/auth/update-timezone` | User's IANA timezone for reminder time calculation | session |
| DELETE | `/api/auth/account` | Delete the account with cascading removal: plants, all push subscriptions, the user; the session is destroyed | session |
| GET | `/api/plants` | List the user's plants | session |
| POST | `/api/plants` | Add a plant (photo is a base64 data URL in `photo_url`) | session |
| PATCH | `/api/plants/:id` | Edit a plant | session |
| DELETE | `/api/plants/:id` | Delete a plant | session |
| POST | `/api/plants/water-all` | `{}`: water the plants the server finds due, on the user's today. `{plant_ids, date}`: water exactly those own plants on that date, never moving a date back (`server/plants/waterAll.ts`) | session |
| POST | `/api/plants/postpone-all` | Postpone due plants: legacy body keeps last-watered date → yesterday; `{"mode":"snooze"}` snoozes them to tomorrow | session |
| POST | `/api/plants/:id/postpone` | Snooze one plant for 1–14 days and write a `postpone` journal entry | session |
| GET | `/api/push/vapid-public-key` | Public VAPID key for Web Push subscription | none |
| POST | `/api/push/subscribe` | Subscribe to Web Push | session |
| DELETE | `/api/push/subscribe` | Unsubscribe from Web Push | session |
| GET | `/api/push/subscription` | Web Push subscription status | session |
| POST | `/api/push/subscribe-expo` | Subscribe to Expo Push (legacy React Native client) | session |
| DELETE | `/api/push/subscribe-expo` | Unsubscribe from Expo Push | session |
| GET | `/api/push/expo-subscription` | Expo Push subscription status | session |
| POST | `/api/push/subscribe-fcm` | Subscribe to FCM (KMP app, FCM token) | session |
| DELETE | `/api/push/subscribe-fcm` | Unsubscribe from FCM | session |
| GET | `/api/push/fcm-subscription` | FCM subscription status | session |
| POST | `/api/push/test` | Send a test Web Push notification to the current user | session |
| POST | `/api/push/check-plants` | Cron check: who needs care — send out reminders | `X-API-Key` or session |
| POST | `/api/import` | Import plants and journal entries from an export file; returns the new ids and the photos still needed (see [Import](#import)) | session |
| POST | `/api/import/photos` | Import one photo, or a cover for a plant that has none | session |

### Import

The app restores an export file in two steps. Both steps are idempotent, so a repeated or interrupted import adds nothing twice.

1. `POST /api/import` with `{plants: [...]}`. Each plant has its `export_id` (the id in the source account), the usual plant fields, optional `snoozed_until` and `created_at`, `cover` (non-null when the export holds a cover), `photos: [{export_id}]` and `events: [{export_id, type, occurred_on, created_at, note?, postpone_days?, soil_moist?}]`. The types are `water`, `fertilize`, `repot`, `prune`, `note` and `postpone`. Photo entries come with their photo (step 2). The answer maps every `export_id` to a server `id` with `status` `added` or `present`, and lists `cover_needed` and `photos_needed` per plant.
2. `POST /api/import/photos` once per needed photo: `{plant_id, export_id, photo, taken_on, caption?, created_at?, event?: {export_id, created_at}}`. For a needed cover: `{plant_id, photo, cover: true}`. The answer is `201 {status: "added"}` or `200 {status: "present"}`.

An item is already present when the account has a row whose server id equals its `export_id` (restore into the source account) or that an earlier import created from it. A plant deleted after an import is created again. Dates and timestamps are stored as sent; no care entries are inferred from plant dates.

Limits per request (larger requests get 400 with the field path, a body over 12 MB gets 413): 50 plants, 2000 entries, 2000 listed photos; one JPEG or PNG data URL of at most 5 MB per photo request; note up to 1000 characters, caption up to 300. Clients split larger files into several requests. A photo for a plant of another account gets 404 `Plant not found`.

## Environment variables

Template — [.env.example](.env.example). The values are secrets and never go into the repository.

| Variable | Purpose |
|-----------|-----------|
| `DATABASE_URL` | PostgreSQL (Neon) connection string |
| `SESSION_SECRET` | Signs session cookies |
| `PUSH_CHECK_API_KEY` | Key for calling the cron endpoint `/api/push/check-plants` |
| `VAPID_PUBLIC_KEY` | Public VAPID key (Web Push) |
| `VAPID_PRIVATE_KEY` | Private VAPID key (Web Push) |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Service account JSON as a single line for FCM HTTP v1; without it the FCM branch of the cron is disabled |
| `PORT` | Server port (default 5000) |
| `NODE_ENV` | Runtime mode (`development` / `production`) |
| `VITE_VAPID_PUBLIC_KEY` | Mentioned in `.env.example`, but the current client does not read it — it requests `/api/push/vapid-public-key` |

VAPID keys are generated once:
```bash
npx web-push generate-vapid-keys
```

## Local development

```bash
git clone https://github.com/vivogf/GreenThumb.git
cd GreenThumb
npm install
cp .env.example .env   # fill in the values (at minimum DATABASE_URL, SESSION_SECRET, the VAPID pair)
npm run dev            # dev server (API + Vite with HMR)
```

| Script | What it does |
|--------|-----------|
| `npm run dev` | Start in development (`tsx server/index-dev.ts`) |
| `npm run build` | Build the client (Vite) and the server bundle (esbuild → `dist/index.js`) |
| `npm run start` | Run the built app (`node dist/index.js`) |
| `npm run check` | Type check (`tsc`) |
| `npm run db:push` | Sync the Drizzle schema with the DB — **use with caution, see below** |

Real-Postgres test of `waterPlantsOnDate` (skipped without the variable; the database name must contain `test`): `docker exec gt-staging-pg createdb -U postgres gt_test_094`, load the real schema with `docker exec gt-staging-pg sh -c 'pg_dump -U postgres --schema-only --no-owner --no-privileges greenthumb_staging | psql -U postgres -q -d gt_test_094'`, then `GT_TEST_PG_URL=postgres://<user>:<password>@127.0.0.1:5442/gt_test_094 node --import tsx --test server/plants/waterPlantsOnDate.pg.test.ts`.

### Local staging (0.9)

Local staging uses the disposable `gt-staging-pg` PostgreSQL container, the `gt-staging-minio` photo-storage container, and this dev server on `127.0.0.1:5100`. Setup, health checks, migrations, safe data reset, and the Android `-PgtBaseUrl=http://10.0.2.2:5100` override are documented in [docs/staging.md](docs/staging.md).

## Deployment

A host-agnostic sequence:

```bash
npm run check
npm run build
# if the DB schema changed — apply the migration (see below)
pm2 restart greenthumb     # config: ecosystem.config.cjs (reads .env and passes it into the process)
```

**Database migrations are manual.** `npm run db:push` (drizzle-kit push) is dangerous: the `session` table (connect-pg-simple) is not described in `shared/schema.ts`, and drizzle-kit may offer to drop it. New tables and columns are created with idempotent SQL scripts / `postgres` scripts (`scripts/`) that run before the restart and can be safely re-run.

## Notifications

An hourly cron calls `POST /api/push/check-plants` with the `X-API-Key` header and sends reminders to those whose plants need care (watering, fertilizing, repotting, pruning).

- **Reminder time** — whole hours only; the user picks the hour, the server normalizes minutes to `:00`
- **Semantics** — the reminder arrives at the start of the first hour that is ≥ the chosen time, in the user's timezone (`users.timezone`; Europe/Moscow if unset). For example, `09:00` → push at 09:00, `09:30` → push at 10:00
- **Deduplication** — the `users.last_notified_date` column (date in the user's local timezone): a repeat tick on the same day does not send a second notification
- **Delivery channels**: Web Push (VAPID) for the PWA, FCM HTTP v1 for the KMP app, Expo Push for the legacy React Native client
- **DB traffic savings** — the cron reads plants with a "slim" query that skips `photo_url` (photos live in the row as base64)

## Related repositories

- **Mobile app (Kotlin Multiplatform, Android):** [github.com/vivogf/greenthumb-mobile](https://github.com/vivogf/greenthumb-mobile)

## Privacy

Privacy policy: [vivogf.github.io/greenthumb-mobile/privacy.html](https://vivogf.github.io/greenthumb-mobile/privacy.html)

## Design

The design system (Zen Minimalist, typography, colors, components) lives in [docs/design-guidelines.md](docs/design-guidelines.md).

## License

MIT
