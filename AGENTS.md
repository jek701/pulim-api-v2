# pulim-api-v2 — agent guide

> Read `../AGENTS.md` (workspace rules and the task workflow) before this file. They are mandatory.

## 1. What this is
The main backend of Pulim, a personal and family finance tracker for Uzbekistan (base currency UZS, UI in uz/ru/en).
It owns all business data and money logic: transactions, cards, budgets, goals, debts, deposits, subscriptions,
planned expenses, households (family), AI chat/forecast, notifications, voice/receipt capture, dev notes.
It also hosts the Telegram bot (webhook) and the background worker.
Callers: the web app / Telegram Mini App (`pulim-ui-v2`), the native iOS app (`pulim-react-native`),
`pulim-payment-api` (signed billing events), `pulim-crm-api` (signed internal calls), Telegram, iPhone Shortcuts.
Runs on the single prod server as pm2 `pulim-api` (`dist/server.js`) and `pulim-worker` (`dist/worker.js`),
port 3111 behind nginx at `https://api.m-pulim.uz`, directory `/root/pulim-api-v2`. Exactly one instance of each.

## 2. Stack
- Node >=24 (engines), TypeScript 5.7 strict, compiled to CommonJS in `dist/`.
- Express 5, helmet, cors, express-rate-limit, pino/pino-http, zod 3, dayjs, busboy (uploads).
- MySQL 8 through Kysely 0.29 + mysql2 3.23 (database `pulim_app`), used as a JSON "document store" (see section 4).
- `firebase-admin` 13 for Firebase Auth only (ID tokens, custom tokens, claims). `@google-cloud/firestore` is only for migration scripts.
- `openai` SDK 6 (Responses API), server side only.
- Tests: vitest 4. Lint: eslint 9 + typescript-eslint. Format: prettier. Dev runner: tsx.

## 3. Layout
```
src/server.ts, worker.ts, app.ts   entry points; app builds Express, worker runs loops
src/config/                        env.ts (zod env schema, all env names), firebaseAuth.ts
src/db/                            database.ts, tables.ts (entity->table), documents.ts (query + tx layer),
                                   values.ts (codec, patch ops), migrate.ts (all migrations, inline), syncIndex.ts,
                                   syncMaintenance.ts, accountDeletion.ts, idempotencyContext.ts
src/domain/                        pure rules: balance.ts, schemas.ts (all zod), entitlements.ts, trial, debt, deposit,
                                   recurrence, clientId, defaultCategories, types
src/routes/                        one *.routes.ts per area; index.ts mounts them
src/controllers/                   thin handlers (crud.ts is the generic factory)
src/services/                      business logic (transaction, card, debt, deposit, savings, subscription,
                                   plannedExpense, household, profile, entitlement, ai, planSetup, accountDeletion,
                                   fxRates, phoneAuth, telegramAuth/Login, shortcut, sync)
src/middleware/                    authenticate, requirePremium, enforceLimit, validate, rateLimit, idempotency,
                                   internalHmac, errorHandler
src/repositories/                  data access helpers (userScopedRepo / readOwned)
src/ai/agent/                      tool-using chat agent (loop, tools, stats, calc, context, settings)
src/plans/                         plan simulator, setup, tools (plans v4)
src/telegram/                      webhook dispatcher, quick entry (LLM parse + resolvers), media, fx queue
src/notifications/                 planner, queue, delivery (APNs + Telegram), collectors, render, schedule, i18n
src/push/                          APNs sender, device registry
src/capture/                       voice / receipt capture, Soliq, quota, merchant directory
src/communications/, src/crm/      campaigns / in-app messages; CRM internal boundary (consent, deletion fan-out)
src/devNotes/                      owner improvement notes
src/prompts/                       legacy chat system prompt + context builder
src/cli/                           accountDeletion, devNotes, merchants, chatEval, planSetupEval, captureEval
tests/<area>/                      vitest, mirrors src areas (account, aiAgent, capture, notifications, push, sync, ...)
scripts/                           migration tooling (scripts/migration/*), build-shortcut.py, offline-sync-dev-server.ts
docs/                              see section 10
```
New code: route in `routes/` + schema in `domain/schemas.ts` + logic in `services/`; pure rules in `domain/`;
every money mutation inside one `runSqlTransaction`. Do not write entity tables outside `db/documents.ts`.

## 4. How it works
**Auth.** Every `/v1/*` call needs `Authorization: Bearer <Firebase ID token>`; `authenticate` sets `req.uid`.
Ownership is enforced through `readOwned` / `userScopedRepo` (403 wrong owner, 404 missing).
Telegram users get uid `tg_<telegramId>`. Sign-in paths: Telegram Mini App `POST /auth/telegram`, native app via bot
deep link (`/auth/telegram/login-request` + `/exchange`, see `docs/telegram-bot-login.md`), phone SMS via Eskiz
(`/auth/phone/send-code|verify`, +998 only). Email/Google/Apple are Firebase client side; the API records metadata in
`POST /v1/profile/bootstrap`. Machine auth: billing/CRM HMAC (`middleware/internalHmac.ts`), Telegram secret header,
Shortcut personal key (`pulim_sc_...`, sha256 stored).

**Document store on MySQL.** Every entity table has `id`, `data_json`, `types_json` plus projection columns filled from
JSON (user_id, household_id, card_id, created_at_ms, ...). Table map in `src/db/tables.ts`. No SQL foreign keys, no joins;
relations live in JSON. Adding a queryable field means adding a projection in `db/documents.ts` (affects all tables).
`runSqlTransaction`: REPEATABLE READ, reads `FOR UPDATE`, writes buffered, all reads before the first write,
retried on deadlock, so never do external side effects inside it. Timestamps are epoch milliseconds.
Extra relational tables: `push_devices`, capture tables, `sync_entries`, `sync_state`, `idempotency_keys`, `schema_migrations`.
The server refuses to start without migration `001_document_tables`.

**Money invariants.** `domain/balance.ts balanceDelta` is the single sign rule (credit card balance = debt used).
Balances are stored, never recomputed; tx row + balance move in one transaction. System operations carry `source`
(transfer, return, debt_payment, savings, deposit_*, subscription) and must use their dedicated endpoints; generic PATCH rejects them.
Statistics must never break: transfers are excluded from income/expense, returns reduce expense, household rows are
excluded from personal analytics. Deleting a card/debt/deposit does not reverse its transactions.
Planned expenses: `POST /v1/planned-expenses/:id/settle`, `/link`, `/unlink`. `paid` and `linkedDays` are server-managed
(never accepted from clients); `link` attaches an existing transaction to a day, `unlink` removes only linked days.

**Premium.** Server-authoritative: `isPremium === true && subscription.premiumUntil > now`. `profile.subscription` is
Premium; the `subscriptions` table is the user's own bills. Free limits live in `domain/entitlements.ts` (`FREE_LIMITS`).
Premium arrives from `pulim-payment-api` via `POST /internal/v1/billing/events` (HMAC, dedupe in `billing_events`,
applied if `version > billingVersion`). One 7-day trial via `POST /v1/profile/trial/start`.

**AI.** `POST /v1/ai/chat` is SSE (`meta`, `status`, `delta`, `done`, `error`; heartbeat every 15 s; `X-Accel-Buffering: no`).
With `AI_AGENT_ENABLED=true` (default) `src/ai/agent/` runs a tool-using agent (read-only tools; the server computes all
numbers; at most `AI_MAX_TOOL_ROUNDS` rounds, then a forced final answer). `AI_AGENT_ENABLED=false` is the rollback flag: it
restores the old snapshot path in `prompts/buildContext.ts` (Telegram uses the same flag). Quota is reserved before the call
and refunded on failure. Free: 10 messages / 30 days; Premium fair use `AI_PREMIUM_MESSAGES_PER_PERIOD` (default 150).
Chat can receive an optional native `planContext` (two extra tools: `get_plan_forecast`, `simulate_purchase`).
One-shot strict-JSON calls: `POST /v1/ai/forecast` (cached 15 min) and `POST /v1/ai/plan-setup` (Premium, 10 s timeout,
deterministic fallback, at most 5 uncached attempts per 24 h). No OpenAI key gives 503 `AI_UNAVAILABLE`.

**Notifications.** The worker plans reminders (15 min loop) and delivers from a queue (5 s loop) with leases so API and
worker never double send. Native APNs is sent directly (ES256 JWT, HTTP/2); Telegram is the fallback and the channel for
Telegram-only users. Custom quiet hours in the profile timezone, hard cap of 6 logical notifications per user per local day
(only urgent budget/billing push bypasses quiet hours). Rollout switches: `NOTIFICATIONS_ENABLED`, `NOTIFY_ALLOWED_UIDS`,
`PUSH_ENABLED`, `NOTIFY_EMBEDDED`. Devices register at `POST /v1/push/devices`.

**Telegram bot.** Webhook, dedupe in `telegram_updates`, answer 200 at once, process async with lease and recovery (30 s).
Free text is LLM-parsed then resolved deterministically (amount, date Asia/Tashkent, category, card); unsure results become drafts.

**Offline sync (native app).** Every document write goes through `SqlTransaction.flush` which records `sync_entries`.
`GET /v1/sync/capabilities` and `/v1/sync/changes`. Optional client ids and `Idempotency-Key` (honoured only on the
`HONOURED` allowlist in `middleware/idempotency.ts`; new single-transaction mutations must be added there).

**Capture.** Voice and receipt scan (`/v1/capture/*`), quota 5 free / 300 Premium per Tashkent month, amounts parsed by code
not by the model. Dark (503 `capture_disabled`) until migration `005_capture` is applied and an OpenAI key exists.

**Account deletion.** `POST /v1/account/delete {confirm:"DELETE"}` (204) soft-deletes: 30-day restore window
(`ACCOUNT_DELETION_GRACE_DAYS`), revokes tokens, disables the Firebase user; the worker purges hourly. Operator CLI:
`node dist/cli/accountDeletion.js list|find|restore|purge` (dev: `npm run account -- ...`).

**Dev notes.** The owner files improvement notes from the apps and bot `/idea`. Only uids in `DEV_NOTES_UIDS` can use
`/v1/dev-notes` (others get 404) and the communications admin. `dist/cli/devNotes.js pending|show|claim|release|resolve|screenshot|find-uid`
is run remotely over SSH by `~/.claude/scripts/pulim-notes.sh`; the `pulim-dev-notes` skill owns the runbook.

**Env switches (names only).** `MAINTENANCE_MODE`, `BACKGROUND_JOBS_ENABLED`, `NOTIFICATIONS_ENABLED`, `NOTIFY_ALLOWED_UIDS`,
`NOTIFY_EMBEDDED`, `PUSH_ENABLED`, `OFFLINE_SYNC_ENABLED`, `AI_AGENT_ENABLED`, `AI_MAX_TOOL_ROUNDS`, `AI_MODEL_*`, `AI_REASONING_*`,
`CAPTURE_*`, `TELEGRAM_*`, `PULIM_CRM_INTERNAL_SECRET`, `PULIM_CRM_API_URL`, `PULIM_PAYMENT_INTERNAL_SECRET`, `DEV_NOTES_UIDS`.
The full list is the zod schemas in `src/config/env.ts` and `src/ai/agent/settings.ts`.

## 5. Contracts with other Pulim projects
- **pulim-react-native and pulim-ui-v2** call `/v1/*`. Response shapes, zod schemas and error codes are the contract.
  Home widget ids are a `z.enum` in `src/domain/schemas.ts` (`balance, askAi, budget, forecast, exchangeRates, recent`),
  shared with the app and web: never rename or remove an id.
  Capabilities (`GET /v1/sync/capabilities`) tell clients which optional features exist; add a flag for new optional behaviour.
- **pulim-payment-api** calls `POST /internal/v1/billing/events` (headers `x-pulim-event-id`, `x-pulim-timestamp`, `x-pulim-signature`;
  secret `PULIM_PAYMENT_INTERNAL_SECRET`). Sources: `atmos`, `apple`, `none`. The API checks the payment service's contract, not vice versa.
- **pulim-crm-api** calls `/internal/v1/crm/*` (HMAC with `PULIM_CRM_INTERNAL_SECRET`; 404 when the secret is unset). The API calls the
  CRM at `PULIM_CRM_API_URL` for deletion fan-out. CRM consent evidence: `PUT /v1/profile/consents/ai`.
- **External:** OpenAI, Telegram Bot API, Eskiz SMS, cbu.uz FX rates, APNs, Firebase Auth.
- **Rule:** a contract change (endpoint, field, enum, error code) is additive first. Update `pulim-api-v2`, then deploy it
  before the client that needs it; clients must feature-detect via capabilities. Domain logic is ported verbatim between UI and API
  (balance, recurrence, entitlements): change both sides together.

## 6. Commands
Verified on 2026-12-11 (all pass):
```bash
npm install                 # or npm ci
npm run dev                 # tsx watch src/server.ts (needs .env, copy from .env.example)
npm run dev:worker          # tsx watch src/worker.ts
npm run typecheck           # tsc --noEmit
npm run lint                # eslint .
npm test                    # vitest run: 110 files passed, 3 skipped (the MySQL integration files)
npm run build               # prebuild cleans dist/, then tsc -p tsconfig.json
```
Other scripts (not re-run now): `npm run format`, `npm run test:mysql` (destructive, only against a local rehearsal DB at
127.0.0.1:3308 with `.env.mysql-test`, `PULIM_MYSQL_TESTS=true`), `npm run eval:chat`, `npm run eval:plan-setup`,
`npm run capture:eval`, `npm run merchants`, `npm run account`, `npm run typecheck:migration`, `npm run data:*` (Firestore migration tools, historical).
Definition of done: `npm run typecheck && npm run lint && npm test && npm run build`.
Known env-dependent tests: the lead expected 14 files (telegram, push, shortcut, notifications format, onboardingCategories HTTP) to fail without
env vars. On this machine (local `.env` present) the full suite passed; on a clean checkout or CI without env vars those files may fail.
Env-dependent test files: on 2026-12-11 the whole suite passed on the owner's Mac (with its local env). On a clean checkout without env vars some telegram/push/shortcut/notifications tests may fail; confirm before calling it a regression.
Chat eval: `npm run eval:chat -- --model <id> --reasoning low --only q1,q2 --out <file>`; `-- --matrix` compares models.
It uses synthetic fixtures and live OpenAI, never the database, and is not part of `npm test`.

## 7. Build, deploy, release
- Deploy: `~/.claude/scripts/pulim-deploy.sh api` (ff-only pull, `npm ci` if lockfile changed, build,
  `pm2 restart pulim-api pulim-worker --update-env`). After restart prod returns 502 for a few seconds, then 401 without auth.
  The script's own health curl on `/` returning 404 is normal; real readiness is `/health/ready`.
  Details and server layout: `../ai/server.md`.
- Order: deploy the API before any client that needs a new endpoint or field. Payment/CRM changes that depend on a new API field: API first.
- **Migrations are run by the OWNER by hand on prod, after a backup, via `npm run db:migrate:prod` (migrator DB user).
  Never by deploy, never by an agent.** The runtime DB user has DML only. Migrations are inline in `src/db/migrate.ts`
  (`001_document_tables` ... `005_capture`); new ones must be additive, idempotent, and the code must be safe without them
  (feature probes return "unavailable" instead of crashing). Document in the change what to run and how to roll back.
- Backups: daily MySQL cron on the server (`/root/pulim-backups/mysql`).
- `ecosystem.config.cjs` defines the two pm2 apps (1 instance each). Never run two workers.

## 8. Edge cases and gotchas
- MySQL may report epoch-ms JSON as `UNSIGNED INTEGER`; the numeric type guard in `db/documents.ts` must include it (past bug: notifications never planned).
- Inside `runSqlTransaction` all reads precede the first write, and the callback can run up to 5 times: no HTTP calls, no sends.
- `POST /v1/transactions` accepts `source: "subscription"` + `sourceLabel` only for historical guest imports; clients must check
  capability `transactionOrigins` first. Other sources are rejected.
- Clear-all-transactions does not reverse balances. `GET /v1/transactions` is unpaginated. `userScopedRepo` sorts in memory.
- Free-plan hole: `PATCH /v1/cards/:id` accepts `cardType`/`balance` without plan checks (known, not fixed).
- Telegram `initData` check has no `auth_date` freshness window (known).
- The prod server is in France: `*.soliq.uz` is geo-blocked, so the phone signs and fetches Soliq itself and uploads `raw` to the API.
- `account/delete` intentionally ignores `Idempotency-Key`; partial failure is a retryable 503 `ACCOUNT_DELETION_FAILED`.
- Household error messages are Russian; users in a household have max 2 members and no leave endpoint.
- Telegram transactions use `origin:'telegram'`, never `source`.
- No TTL cleanup for drafts, markers, notifications, phone codes, invites (retention undecided).
- `PHONE_AUTH_DEBUG_ECHO_CODE` is rejected in production. SMS texts must match approved Eskiz templates (`MESSAGE_TEMPLATES`).
- Firestore leftovers (`firebase.json`, `firestore.indexes.json`, old docs) are historical; there is no Firestore use at runtime since 2026-10-13.
- `.env.example` is missing some names (e.g. `BIND_HOST`, `TELEGRAM_TRANSCRIBE_MODEL`); check `src/config/env.ts` for the truth.
- Untracked or modified `dist/` is build output; do not commit or hand edit it.

## 9. Rules for agents in this project
- Never read, print or commit `.env*`, `serviceAccountKey.json`, `oldServiceAccountKey.json`, `.migration-artifacts/`, `*.p8`
  or any credential. Refer to env vars by NAME only. Never log tokens, OTPs, phone numbers or card data.
- Ask the owner before touching balance/transaction math, payments, migrations, auth, production config, enabling notifications,
  or deleting user data (workspace high-risk list).
- Validate every input with zod (`domain/schemas.ts` + `validate` middleware); throw `AppError` with an UPPER_SNAKE code; wrap handlers in `asyncHandler`;
  log with pino dotted event names.
- Every `/v1` endpoint needs authentication and object-level ownership checks; machine endpoints verify HMAC/secret headers.
- New user-facing text (bot, notifications, SMS, errors shown in apps) in all three locales uz/ru/en, default `uz`.
- Keep responses additive; never rename fields or enum values the apps already use (home widget ids especially).
- Premium-gate in the server (`requirePremium`, `enforceLimit`), never trust the client.
- New behaviour gets tests next to its area under `tests/`; money and permission paths need failure-path tests.
  Mocked unit tests do not prove SQL atomicity: use `npm run test:mysql` for that, only against the local rehearsal DB.
- Do not add dependencies without a reason. Branches and commits follow `../ai/workflow.md`: work on `task/<slug>` from `main`; never commit on `main`; merge only after the owner's OK.
- Docs may drift: when code and a doc disagree, trust the code and fix the doc in the same change.
- Reply language to the owner: Russian; code, commits and docs in English.

## 10. Further docs
- `docs/ai/overview.md`, `docs/ai/api.md`, `docs/ai/workflow.md` (snapshot 2026-10-21, partly stale: HEAD references, test counts, "work on main" wording; api.md still the longest reference for endpoints, notifications, capture).
- `docs/offline-sync.md` (sync contract, labelled DRAFT but implemented), `docs/telegram-bot-login.md` (native login via bot).
- `docs/account-soft-delete.md` (brief) and `docs/account-soft-delete-report.md`, `docs/next/api1-account-deletion-report.md` (retention inventory).
- `docs/ai-agent/waveA-api.md`, `waveA-report.md`, `eval-matrix-2026-11-09.json` (chat agent design and eval results).
- `docs/plans-v4/a-api.md` (plan-setup, planSettings, planContext), `docs/iap/README.md` (Apple IAP billing events).
- `docs/next/task3-api-report.md`, `task4-api-report.md` (capture), `api2-crm-internal-report.md` (CRM boundary).
- `docs/mysql-cutover.ru.md`, `docs/mysql-migration-progress.ru.md` (Firestore to MySQL, historical, Russian).
- `docs/TZ-notifications.md`, `docs/TZ-telegram-quick-entry.md` (original specs, still mention Firestore: stale in storage details).
- `README.md` (setup; incomplete endpoint list and outdated script list).
