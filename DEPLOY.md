# Tomato Live — Deployment Guide (Windows Beginner Friendly)

Step-by-step instructions to rotate the exposed keys, deploy the backend on **Render**, deploy the frontend on **Vercel**, and keep the free backend awake with **UptimeRobot**.

> Never paste real secrets, passwords, or database URLs into `.env.example` or commit them to Git.

---

## (a) Rotate the Gemini API Key

1. Open [https://aistudio.google.com/apikey](https://aistudio.google.com/apikey) and sign in.
2. Find the old API key used in this project and click **Delete** (or the trash icon) to revoke it immediately.
3. Click **Create API key**, select a project (or create a new one), and copy the new key somewhere safe temporarily.
4. Open your local `.env` file in the repo root and update:
   ```text
   GEMINI_API_KEY=<paste-new-key-here>
   ```
5. Save `.env`. (Do **not** touch `.env.example`.)

---

## (b) Reset Neon Passwords (`main` and `test` branches) and Update `.env`

1. Open [https://console.neon.tech](https://console.neon.tech) and open your **Tomato Live** project.
2. Reset the password for the **`main`** branch:
   - Go to **Branches** → select **`main`** → **Roles** (or **Dashboard → Connection Details**).
   - Click the three dots (`...`) next to your database role (usually `neondb_owner`) → **Reset password**.
   - Copy the **Pooled connection** string (hostname contains `-pooler`) → paste into `.env` as `DATABASE_URL`.
   - Switch the toggle off for pooled / copy the **Direct connection** string (no `-pooler`) → paste into `.env` as `DATABASE_URL_DIRECT`.
3. Reset the password for the **`test`** branch:
   - Go to **Branches** → select **`test`** → reset the role password there too.
   - Copy the new `test` branch connection string → paste into `.env` as `TEST_DATABASE_URL`.
4. Confirm PostGIS is enabled on both branches (SQL Editor):
   ```sql
   CREATE EXTENSION IF NOT EXISTS postgis;
   ```
5. In PowerShell, verify both branches connect cleanly:
   ```powershell
   npm run migrate
   npm run migrate:test
   ```

---

## (c) Create the Render Backend Web Service (Free, Docker, Singapore)

1. Go to [https://dashboard.render.com](https://dashboard.render.com) and sign in with GitHub.
2. Click **New +** → **Web Service**.
3. Select your `TomatoLive` GitHub repository and click **Connect**.
4. Configure the service:
   - **Name:** `tomato-live-api`
   - **Region:** `Singapore` (same region as Neon for lowest dispatch latency)
   - **Branch:** `main`
   - **Runtime:** `Docker` (Render will detect the root `Dockerfile` automatically)
   - **Instance Type:** `Free`
   - **Health Check Path:** `/health`
   - **Docker Command:** leave default (the `Dockerfile` already runs `node dist/migrate.js && node dist/server.js`)
5. Under **Environment Variables**, add these keys (paste your real values from `.env`):
   - `DATABASE_URL` → Neon `main` **pooled** URL
   - `DATABASE_URL_DIRECT` → Neon `main` **direct** URL
   - `JWT_SECRET` → a strong random string (at least 32 characters)
   - `ADMIN_EMAIL` → your admin email
   - `ADMIN_PASSWORD` → your strong admin password (8+ chars)
   - `WEBHOOK_SECRET` → your webhook secret (e.g., grading value)
   - `GEMINI_API_KEY` → your **new rotated** Gemini key (or leave blank to use deterministic fallback)
   - `EVAL_MODE` → `true` while using `/demo` or automated grading (switch to `false` when done!)
   - `CORS_ORIGINS` → temporary value `http://localhost:3001` (you will update this in step (e))
   - *(Defaults from `render.yaml` like `PG_POOL_MAX=8`, `DISPATCH_WORKER_CONCURRENCY=10`, `PGBOSS_POLL_INTERVAL_SECONDS=1`, `REQUIRE_PAYMENT_FOR_ACCEPT=true`, `DISPATCH_RADIUS_KM=5`, `DISPATCH_RADIUS_MAX_KM=10` can also be added if creating manually instead of Blueprint.)*
6. Click **Create Web Service** and wait ~2–4 minutes for the build & first migration to finish.
7. Copy your new Render backend URL (for example `https://tomato-live-api.onrender.com`).

---

## (d) Deploy `frontend/` to Vercel

1. Go to [https://vercel.com/new](https://vercel.com/new) and sign in with GitHub.
2. Import your `TomatoLive` repository.
3. **Important:** click **Edit** next to **Root Directory** and set it to **`frontend`**.
4. Framework Preset should auto-detect **Next.js**.
5. Expand **Environment Variables** and add:
   - Key: `NEXT_PUBLIC_API_URL`
   - Value: your Render backend URL **with no trailing slash** (e.g. `https://tomato-live-api.onrender.com`)
   - *(Note: `NEXT_PUBLIC_API_URL` is baked in at build time, so if you ever change the backend URL you must redeploy on Vercel.)*
6. Click **Deploy** and wait ~1–2 minutes.
7. Copy your live Vercel URL (e.g. `https://tomato-live-xyz.vercel.app`).

---

## (e) Set `CORS_ORIGINS` on Render and Redeploy

1. Go back to your Render dashboard → `tomato-live-api` → **Environment**.
2. Edit **`CORS_ORIGINS`** to include your Vercel URL (no trailing slash; comma-separate multiple origins):
   ```text
   https://<your-vercel-domain>.vercel.app,http://localhost:3001
   ```
3. Click **Save Changes** (Render triggers a redeploy automatically; or click **Manual Deploy → Deploy latest commit**).
4. Once live, open `https://<your-vercel-domain>.vercel.app/demo` and test the full flow.

---

## (f) Keep Render Awake with UptimeRobot

1. Go to [https://uptimerobot.com](https://uptimerobot.com) and sign in (free plan).
2. Click **+ Add New Monitor**.
3. Set:
   - **Monitor Type:** `HTTP(s)`
   - **Friendly Name:** `Tomato Live Health`
   - **URL:** `https://<your-render-domain>.onrender.com/health`
   - **Monitoring Interval:** `5 minutes`
4. Click **Create Monitor**. This prevents the Render free web service from sleeping during grading.

---

## (g) PowerShell Smoke Test

Replace `<YOUR_RENDER_URL>` with your real Render URL (no trailing slash):

```powershell
$BASE = "https://<YOUR_RENDER_URL>.onrender.com"

# 1. Health check (expect status=ok, db=up)
Invoke-RestMethod -Method Get -Uri "$BASE/health"

# 2. OpenAPI spec (expect openapi=3.0.3)
(Invoke-RestMethod -Method Get -Uri "$BASE/docs.json").openapi

# 3. Swagger UI (expect HTTP 200)
(Invoke-WebRequest -UseBasicParsing -Uri "$BASE/docs/").StatusCode

# 4. Eval actors (only works when EVAL_MODE=true; expect 1 restaurant, 1 customer, 3 riders)
$body = @{
  riders = 3
  restaurants = 1
  customers = 1
  near = @{ lat = 12.9716; lng = 77.5946 }
  rider_capacity = 2
} | ConvertTo-Json -Depth 4

$actors = Invoke-RestMethod -Method Post -Uri "$BASE/api/eval/actors" -ContentType "application/json" -Body $body
$actors.riders.Count      # should be 3
$actors.restaurants.Count # should be 1
$actors.customers.Count   # should be 1
```
