# Deploying FolioSync on Railway (100% Railway-Native Stack)

FolioSync uses **zero AWS services or SDKs** and is wired directly into Railway's full platform feature set:

| Capability | Railway-Native Feature Used | Code Location |
| :--- | :--- | :--- |
| **Infrastructure as Code** | TypeScript IaC (`.railway/railway.ts` via `railway/iac` SDK — replaces deprecated `railway.toml`) | [.railway/railway.ts](.railway/railway.ts) |
| **Primary Database** | Railway Managed PostgreSQL 16 (private network `*.railway.internal`) | [packages/db/src/client.ts](packages/db/src/client.ts) |
| **Real-Time Backplane & Tickets** | Railway Managed Redis (dual-stack IPv6 `family: 0`) | [apps/sync-gateway/src/backplane.ts](apps/sync-gateway/src/backplane.ts) |
| **PDF Object Storage** | **Railway Storage Bucket** (native SigV4 client, virtual-hosted URLs, zero `@aws-sdk/*`) + **Railway Volume** fallback (`RAILWAY_VOLUME_MOUNT_PATH`) | [apps/api/src/storage.ts](apps/api/src/storage.ts) |
| **Distributed Tracing** | **Railway OpenTelemetry Tracing** (Node SDK + ESM hooks on `api` & `sync-gateway`, `@vercel/otel` on `web`, custom OCC/Bucket/CRDT spans) | `apps/*/src/tracing.ts`, `apps/web/src/instrumentation.ts` |
| **Feature Flags** | **Railway Feature Flags (Signals)** via `railway` TS SDK (`GET /api/v1/flags`) | [apps/api/src/feature-flags.ts](apps/api/src/feature-flags.ts) |
| **Edge Caching** | **Railway Edge CDN** (`cdn: { enabled: true, htmlCaching: "never", purgeOnDeploy: "all" }` on `web`) | [.railway/railway.ts](.railway/railway.ts) |
| **Zero-Downtime Deploys** | `overlapSeconds` + `drainingSeconds` + `/health` & `/api/health` checks + `SIGTERM` CRDT WAL flush | [.railway/railway.ts](.railway/railway.ts) |

---

## Step 1: Provision Infrastructure via Railway IaC

```bash
# 1. Link or initialize your Railway project
railway init --name foliosync-pdf-platform

# 2. Preview the exact IaC plan (Postgres, Redis, Bucket, api, sync-gateway, web)
railway config plan

# 3. Apply after reviewing the plan
railway config apply
```

## Step 2: Wire Railway Storage Bucket Credentials

```bash
# Inspect your Railway Storage Bucket credentials (zero AWS account required)
railway bucket credentials --bucket pdf-storage --json

# Set them on the `api` service
railway variable set \
  RAILWAY_BUCKET_NAME=<bucketName> \
  RAILWAY_BUCKET_ENDPOINT=<endpoint> \
  RAILWAY_BUCKET_REGION=<region> \
  RAILWAY_BUCKET_ACCESS_KEY_ID=<accessKeyId> \
  RAILWAY_BUCKET_SECRET_ACCESS_KEY=<secretAccessKey> \
  --service api
```

## Step 3: Generate Public Domains & Wire Cross-Service Variables

```bash
railway domain --service sync-gateway --json
railway domain --service api --json
railway domain --service web --json

railway variable set \
  WS_PUBLIC_URL='wss://${{sync-gateway.RAILWAY_PUBLIC_DOMAIN}}' \
  CORS_ORIGIN='https://${{web.RAILWAY_PUBLIC_DOMAIN}}' \
  --service api

railway variable set \
  API_PUBLIC_URL='https://${{api.RAILWAY_PUBLIC_DOMAIN}}' \
  --service web
```

## Step 4: Configure Railway Feature Flags & Tracing

Create a Railway Project Token in **Project Settings → Tokens** and set `RAILWAY_TOKEN` on `api` so runtime flags sync automatically:

```bash
railway flag set strict-blind-review-enabled true --scope project:<project-id>
railway flag set flattened-pdf-export-enabled true --scope project:<project-id>
railway flag set demo-accounts-enabled false --scope project:<project-id>
railway flag set max-concurrent-editors 100 --type number --scope project:<project-id>
```

Enable tracing per service in your target environment (or via `.railway/railway.ts` on CLI 5.63+):

```bash
railway trace enable --all --environment production
```

## Step 5: Deploy & Verify

```bash
railway up --service sync-gateway --ci -m "Deploy Sync Gateway"
railway up --service api --ci -m "Deploy Core API"
railway up --service web --ci -m "Deploy Web Studio"
```

Verify every endpoint:
- `GET https://<api-domain>/health` → confirms `db: "postgres"`, `storage: "railway-bucket"`, `featureFlags: "railway-flags"`, `tracing: true`.
- `GET https://<sync-domain>/health` → confirms `backplane: "redis"`, `tracing: true`.
- `GET https://<web-domain>/api/health` → confirms `status: "ok"`.
- Check response header `x-railway-trace-id` and inspect the span tree in Railway's **Traces** tab.
