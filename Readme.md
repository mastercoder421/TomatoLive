# Tomato Live

Order dispatch and live tracking backend built with Node.js, TypeScript (strict), Express, Zod, PostgreSQL + PostGIS (Neon), and Vitest.

---

## Running Locally (Windows PowerShell + Neon)

### 1. Create a Neon project with two branches
1. Create a free project on [Neon](https://neon.tech) (`main` branch is created automatically).
2. Create a second branch named **`test`** from `main` for automated integration tests.
   - Integration tests refuse to run if `TEST_DATABASE_URL` is missing or points to the same database as `DATABASE_URL` / `DATABASE_URL_DIRECT`.
3. Enable PostGIS on **both** branches (Neon SQL Editor):
   ```sql
   CREATE EXTENSION IF NOT EXISTS postgis;
   ```
   *(Migration `001_init_extensions_and_users.sql` also runs `CREATE EXTENSION IF NOT EXISTS postgis;` automatically.)*

### 2. Configure `.env`
Copy `.env.example` to `.env` — **never edit or commit secrets into `.env.example`**:

```powershell
Copy-Item .env.example .env
```

Fill in these variables in `.env`:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon `main` branch connection string (use the **pooled** URL with `-pooler` for the API). |
| `DATABASE_URL_DIRECT` | Neon `main` branch **direct** (non-pooled) URL used by `pg-boss` and migrations. |
| `TEST_DATABASE_URL` | Neon `test` branch connection string (must differ from `DATABASE_URL`). |
| `JWT_SECRET` | Random secret string (minimum 16 characters; recommend 32+). |
| `JWT_EXPIRES_IN` | Token lifetime (default `24h`). |
| `ADMIN_EMAIL` | Email used by `npm run seed:admin`. |
| `ADMIN_PASSWORD` | Password (minimum 8 characters) used by `npm run seed:admin`. |
| `WEBHOOK_SECRET` | HMAC secret for `POST /api/payments/webhook`. |
| `REQUIRE_PAYMENT_FOR_ACCEPT` | `true` (default) blocks restaurant accept until payment succeeds. |
| `DISPATCH_RADIUS_KM` | Initial rider search radius in km (default `5`). |
| `DISPATCH_RADIUS_MAX_KM` | Expanded rider search radius in km (default `10`). |
| `PGBOSS_POLL_INTERVAL_SECONDS` | `pg-boss` poll interval in seconds (default `1`). |
| `GEMINI_API_KEY` | Optional; used in Phase 7 AI Support. |
| `EVAL_MODE` | Keep `false` except during automated grading. |

All scripts (`migrate`, `migrate:test`, `seed:admin`, `mock:payment`), `src/server.ts`, and Vitest load `.env` automatically via `dotenv/config` without overriding environment variables already set by CI or Render.

### 3. Install, migrate, seed, and test (PowerShell)

```powershell
# Install dependencies
npm install

# Type-check and build
npm run typecheck
npm run build

# Migrate main Neon branch and seed admin account
npm run migrate
npm run seed:admin

# Migrate test Neon branch
npm run migrate:test

# Run all unit + HTTP contract tests
npx vitest run tests/common.test.ts tests/auth.test.ts tests/health-and-validation.test.ts tests/order-transitions.test.ts tests/orders.test.ts tests/payments.test.ts tests/test-db-guard.test.ts

# Run real-Postgres integration tests (reads TEST_DATABASE_URL from .env)
npm run test:integration

# Run the entire suite (unit + integration)
npm test
```

### 4. Local dev server & mock payment webhook

```powershell
npm run dev

# In another PowerShell window, send a signed payment webhook:
npm run mock:payment -- --order-id <uuid> --amount 29.50
```

Interactive OpenAPI docs are served at `http://localhost:3000/docs` (raw spec at `/docs.json`), and health checks at `http://localhost:3000/health`.

### Alternative: Local Docker PostGIS

```powershell
docker compose up -d
# Point DATABASE_URL, DATABASE_URL_DIRECT, and a separate TEST_DATABASE_URL DB to localhost:5432
```

---

## Design Notes (Interview Walkthrough)

### How Double Assignment Is Prevented
Dispatch uses defense in depth inside PostgreSQL — no Redis locks and no cached counters:
1. **One active offer per order (DB backstop):** A partial unique index `uq_offers_one_pending_per_order` on `offers(order_id) WHERE status = 'PENDING'` makes it physically impossible for two dispatch jobs to hold live offers for the same order.
2. **One rider locked at a time during dispatch:** Each candidate rider row is locked with `FOR UPDATE SKIP LOCKED` before computing load (`active assigned orders + unexpired PENDING offers`). Two parallel dispatches never overbook the same rider, and workers never stall waiting on another worker's rider.
3. **4-step accept transaction:**
   1. `SELECT offer FOR UPDATE` — ensures it is still `PENDING` and not expired (same rider repeating gets idempotent `200`).
   2. `SELECT rider FOR UPDATE` — checks live active order count is below `capacity`.
   3. Guarded `UPDATE orders SET rider_id = $rider WHERE id = $order AND status = 'READY' AND rider_id IS NULL` — if 0 rows change, someone else already got the order (`409 ORDER_ALREADY_ASSIGNED`).
   4. Mark the offer `ACCEPTED` and cancel any sibling offers.
4. **Derived capacity (zero drift):** Rider load is always computed from live `orders` and unexpired `offers` rows. Marking an order `DELIVERED` frees capacity automatically without maintaining a separate counter that could fall out of sync.

### What Happens on a Late Accept (After Timeout)
- Every offer has a hard `expires_at` timestamp (30s TTL) and a delayed `pg-boss` `offer-timeout` job scheduled for that moment.
- If a rider accepts after `expires_at` (even if the timeout job has not fired yet), the accept transaction sees `status = 'EXPIRED'` or `expires_at <= now()` and immediately returns **`409 OFFER_EXPIRED` with zero database mutations**.
- The `offer-timeout` job owns moving the order on: it locks the offer, marks it `EXPIRED`, records `OFFER_EXPIRED` in `order_events`, and re-enqueues `dispatch-order` excluding that rider.
- Expired offers are also immediately hidden from `GET /api/riders/:id/offers` and excluded from rider load counts via `expires_at > now()`.

### How Location Writes Scale
- **Coalesced in-memory buffer:** `POST /api/riders/:id/location` does **not** write a row per GPS ping. Pings overwrite a `Map<riderId, latestPing>` in memory, so if a rider pings multiple times in a second only the latest position is kept.
- **~1s batched update:** Every ~1 second the buffer flushes as a single `UPDATE riders ... FROM unnest(...)` query — one round-trip for the entire fleet.
- **One hot row per rider + partial GIST index:** The `riders` table stays small (one row per rider), and `idx_riders_location_online_gist` only indexes `ONLINE` riders so nearest-rider KNN queries (`ST_DWithin` + `location <-> point`) stay fast.
- **Downsampled breadcrumbs:** Historical positions are written to `rider_location_history` at most once per rider per 30 seconds in a single batched `INSERT`.
- **What changes at 50k orders/day:** Partition `rider_location_history` by day/month with automatic retention drop, and move hot rider location state (and the shared SSE pub/sub bus) to Redis (`GEOADD` / `GEOSEARCH`) while keeping PostgreSQL as the source of truth for orders, payments, and assignments.
