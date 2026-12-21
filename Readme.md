# Tomato Live

Order dispatch and live tracking backend built with Node.js 20, TypeScript (strict), Express, Zod, PostgreSQL + PostGIS (Neon), `pg-boss`, Server-Sent Events, and Vitest.

All error responses use the exact contract:

```json
{ "error": { "code": "...", "message": "...", "details": {} } }
```

---

## Architecture

API and background worker run in **one process** on Render's free web service, while staying cleanly decoupled behind `TrackingBus` and Postgres (`pg-boss` + tables) so they can be split into separate deployments later.

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Riders / Admin"]
  Webhook["Payment Provider\n(HMAC Webhook)"]
  Gemini["Gemini API\n(Function Calling)"]

  subgraph App["Single Node.js Process (Render Free Web Service)"]
    API["Express API\n(auth, orders, payments,\nriders, tracking, support, eval)"]
    Bus["InProcessTrackingBus\n(EventEmitter + ring buffer)"]
    Buf["LocationBuffer\n(~1s coalescing Map)"]
    Worker["Background Worker\n(pg-boss, sweeper, reconciler)"]
  end

  subgraph Neon["PostgreSQL + PostGIS (Neon)"]
    Pooled["Pooled Endpoint\n(DATABASE_URL)"]
    Direct["Direct Endpoint\n(DATABASE_URL_DIRECT)"]
    DB[("Tables + Partial Unique\n& GIST Indexes + pgboss")]
  end

  Clients --> API
  Webhook -->|"raw body + X-Signature"| API
  API -->|"SSE"| Bus
  API -->|"GPS pings"| Buf
  API -->|"SQL queries"| Pooled --> DB
  API -->|"POST /api/support/ask"| Gemini
  Buf -->|"batched unnest() UPDATE"| Pooled
  Worker -->|"pg-boss queues (~1s poll)"| Direct --> DB
  Worker -->|"flushed pings"| Bus
```

---

## Running Locally (Windows PowerShell + Neon)

### 1. Create a Neon project with two branches
1. Create a free project on [Neon](https://neon.tech) (`main` branch is created automatically).
2. Create a second branch named **`test`** from `main` for automated integration tests.
   - Integration tests fail loudly if `TEST_DATABASE_URL` is missing or points to the same database as `DATABASE_URL` / `DATABASE_URL_DIRECT`.
3. Enable PostGIS on **both** branches (Neon SQL Editor):
   ```sql
   CREATE EXTENSION IF NOT EXISTS postgis;
   ```
   *(Migration `001_init_extensions_and_users.sql` also runs this automatically.)*

### 2. Configure `.env`
Copy `.env.example` to `.env` — **never put real values in `.env.example`**:

```powershell
Copy-Item .env.example .env
```

All scripts (`migrate`, `migrate:test`, `seed:admin`, `mock:payment`, `simulate`), `src/server.ts`, `src/worker.ts`, and Vitest load `.env` automatically via `dotenv/config` without overriding environment variables already set by CI or Render.

### 3. Install, migrate, seed, test, and run (PowerShell)

```powershell
npm install
npm run typecheck
npm run build

# Migrate main branch and seed admin account
npm run migrate
npm run seed:admin

# Migrate test branch
npm run migrate:test

# Run unit + HTTP tests
npx vitest run tests/common.test.ts tests/auth.test.ts tests/health-and-validation.test.ts tests/order-transitions.test.ts tests/orders.test.ts tests/payments.test.ts tests/riders.test.ts tests/tracking.test.ts tests/support.test.ts tests/test-db-guard.test.ts

# Run real-Postgres integration & race tests (reads TEST_DATABASE_URL from .env)
npm run test:integration

# Run the full test suite (unit + integration)
npm test

# Start dev server
npm run dev

# Send a signed mock payment webhook
npm run mock:payment -- --order-id <uuid> --amount 29.50

# Run the 100-rider, 300-order simulator against TEST_DATABASE_URL
npm run simulate -- --riders 100 --orders 300 --duration-sec 120
```

Interactive OpenAPI docs: `http://localhost:3000/docs` (JSON spec at `/docs.json`). Health check: `http://localhost:3000/health`.

### Alternative: Local Docker PostGIS

```powershell
docker compose up -d
```

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `PORT` | `3000` | HTTP port |
| `LOG_LEVEL` | `info` | `pino` log level |
| `DATABASE_URL` | *(required)* | Neon **pooled** (`-pooler`) URL for API queries |
| `DATABASE_URL_DIRECT` | falls back to `DATABASE_URL` | Neon **direct** (non-pooled) URL for `pg-boss` & migrations |
| `TEST_DATABASE_URL` | *(required for integration tests)* | Separate Neon `test` branch URL |
| `PG_POOL_MAX` | `5` | App DB connection pool limit |
| `PG_CONNECT_MAX_RETRIES` | `10` | Cold-start retry count |
| `PG_CONNECT_RETRY_BASE_MS` | `500` | Cold-start exponential backoff base |
| `JWT_SECRET` | *(required, ≥16 chars)* | HMAC secret for signing JWTs |
| `JWT_EXPIRES_IN` | `24h` | JWT lifetime |
| `ADMIN_EMAIL` | — | Used by `npm run seed:admin` |
| `ADMIN_PASSWORD` | — | Used by `npm run seed:admin` |
| `WEBHOOK_SECRET` | *(required)* | HMAC secret for `POST /api/payments/webhook` |
| `WEBHOOK_REPLAY_WINDOW_SECONDS` | `300` | Webhook replay window (5 min) |
| `REQUIRE_PAYMENT_FOR_ACCEPT` | `true` | Block restaurant accept until payment succeeds (`409 PAYMENT_REQUIRED`) |
| `DISPATCH_RADIUS_KM` | `5` | Initial PostGIS rider search radius |
| `DISPATCH_RADIUS_MAX_KM` | `10` | Expanded fallback rider search radius |
| `DISPATCH_WORKER_CONCURRENCY` | `10` | Concurrent `pg-boss` `dispatch-order` workers |
| `PGBOSS_POLL_INTERVAL_SECONDS` | `1` | `pg-boss` poll interval for prompt `offer-timeout` |
| `GEMINI_API_KEY` | *(optional)* | Enables Gemini function calling; falls back deterministically if unset |
| `EVAL_MODE` | `false` | Enables `POST /api/eval/actors` only when `true` |

---

## SSE Live Tracking Format (`GET /api/orders/:id/track`)

- Auth: customer owner or `admin` via `Authorization: Bearer <jwt>` **or** `?token=<jwt>` (for browser `EventSource`).
- Every event carries an incremental `id:`, `event:`, and JSON `data:` with an ISO `timestamp`.
- Sends a heartbeat comment every 15s (`: heartbeat <iso>`).
- Supports best-effort `Last-Event-ID` replay from an in-memory 50-event ring buffer per order (falls back to a fresh `snapshot` if unknown/evicted).
- Listeners and heartbeat timers are cleaned up on client disconnect.
- ETA formula: `haversine(rider -> next_stop) / 20 km/h + 120s`, throttled to at most once per 5s per order. `next_stop` is `restaurant` before `PICKED_UP` and `customer` from `PICKED_UP` onward.

Example stream:

```text
id: 0
event: snapshot
data: {"order_id":"99999999-9999-4999-8999-999999999999","status":"PICKED_UP","payment_status":"PAID","rider_id":"44444444-4444-4444-8444-444444444444","rider_location":{"lat":12.99,"lng":77.61},"eta_seconds":612,"timestamp":"2026-12-21T10:00:00.000Z"}

id: 1
event: rider_location
data: {"order_id":"99999999-9999-4999-8999-999999999999","rider_id":"44444444-4444-4444-8444-444444444444","lat":12.982,"lng":77.603,"timestamp":"2026-12-21T10:00:02.000Z"}

id: 2
event: eta_updated
data: {"order_id":"99999999-9999-4999-8999-999999999999","eta_seconds":425,"distance_meters":1694,"next_stop":"customer","timestamp":"2026-12-21T10:00:05.000Z"}

id: 3
event: status_changed
data: {"order_id":"99999999-9999-4999-8999-999999999999","from_status":"PICKED_UP","to_status":"DELIVERED","actor_role":"rider","timestamp":"2026-12-21T10:07:10.000Z"}

: heartbeat 2026-12-21T10:07:25.000Z
```

---

## Deployment (Render + Neon + UptimeRobot)

1. **Neon:**
   - Enable PostGIS (`CREATE EXTENSION IF NOT EXISTS postgis;`) on `main`.
   - Copy both the **pooled** connection string (`DATABASE_URL`, hostname includes `-pooler`) and the **direct** connection string (`DATABASE_URL_DIRECT`, no `-pooler`).
2. **Render (Blueprints / `render.yaml`):**
   - Connect this GitHub repo on Render and deploy using [render.yaml](render.yaml).
   - It deploys a single free Docker web service in `singapore` (same region as Neon for low latency), runs `node dist/migrate.js && node dist/server.js` on startup, and probes `/health`.
   - Set the secret env vars in the Render dashboard (`DATABASE_URL`, `DATABASE_URL_DIRECT`, `WEBHOOK_SECRET`, optional `GEMINI_API_KEY`). Keep `EVAL_MODE=false` except during automated grading.
3. **UptimeRobot:**
   - Add a free HTTP(S) monitor pinging `https://<your-render-url>/health` every 5 minutes so the free web service does not sleep during testing.

---

## Design Notes (Interview Walkthrough)

### How Double Assignment Is Prevented
Dispatch uses defense in depth inside PostgreSQL — no Redis locks and no cached counters:
1. **One active offer per order (DB backstop):** Partial unique index `uq_offers_one_pending_per_order` on `offers(order_id) WHERE status = 'PENDING'` guarantees two dispatch jobs can never hold live offers for the same order.
2. **One rider locked at a time during dispatch:** Candidate selection pre-filters likely-free riders in one query, then each candidate row is locked with `FOR UPDATE SKIP LOCKED` while re-checking live load (`active assigned orders + unexpired PENDING offers`) in the same round-trip. Two parallel dispatches never overbook the same rider, and workers never stall behind another worker's lock.
3. **4-step accept transaction:**
   1. `SELECT offer FOR UPDATE` — ensures `PENDING` and not expired (same rider repeating gets idempotent `200`).
   2. `SELECT rider FOR UPDATE` — verifies active order count `< capacity`.
   3. Guarded `UPDATE orders SET rider_id = $rider WHERE id = $order AND status = 'READY' AND rider_id IS NULL` — if 0 rows change, someone else already got the order (`409 ORDER_ALREADY_ASSIGNED`).
   4. Mark the offer `ACCEPTED` and cancel any sibling offers.
4. **Derived capacity (zero drift):** Rider load is always derived from live `orders` and unexpired `offers` rows. Marking an order `DELIVERED` frees capacity automatically without maintaining a counter that could drift.

### What Happens on a Late Accept (After Timeout)
- Every offer has a hard `expires_at` timestamp (30s TTL) and a delayed `pg-boss` `offer-timeout` job scheduled for that time.
- If a rider accepts after `expires_at` (even before the timeout job runs), the accept transaction returns **`409 OFFER_EXPIRED` with zero database mutations**.
- The `offer-timeout` job owns moving the order on: it locks the offer, marks it `EXPIRED`, records `OFFER_EXPIRED` in `order_events`, and re-enqueues `dispatch-order` excluding that rider.
- Expired offers are immediately hidden from `GET /api/riders/:id/offers` and excluded from load counts via `expires_at > now()`.

### How Location Writes Scale
- **Coalesced in-memory buffer:** `POST /api/riders/:id/location` never writes a row per GPS ping. Pings overwrite a `Map<riderId, latestPing>` in memory so the latest position per rider wins.
- **~1s batched update:** Every ~1 second the buffer flushes as ONE `UPDATE riders ... FROM unnest(...)` query — one round-trip for the entire fleet.
- **One hot row per rider + partial GIST index:** The `riders` table stays small (one row per rider), and `idx_riders_location_online_gist` only indexes `ONLINE` riders so nearest-rider KNN queries (`ST_DWithin` + `location <-> point`) stay fast.
- **Downsampled breadcrumbs:** Historical positions are written to `rider_location_history` at most once per rider per 30 seconds in a single batched `INSERT`.
- **What changes at 50k orders/day:** Partition `rider_location_history` by day/month for cheap retention drops, and move hot rider location state (and the shared SSE pub/sub bus) to Redis (`GEOADD` / `GEOSEARCH`) while keeping PostgreSQL as the source of truth for orders, payments, and assignments.
