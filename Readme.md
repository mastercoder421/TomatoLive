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
