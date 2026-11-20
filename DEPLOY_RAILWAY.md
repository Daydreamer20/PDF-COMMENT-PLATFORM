# Deploying LRQAS on Railway (100% Railway-Native Stack)

**LRQAS — Learning Resource Quality Assurance System** uses **zero AWS services or SDKs** and is wired directly into Railway's full platform feature set:

| Capability | Railway-Native Feature Used | Code Location |
| :--- | :--- | :--- |
| **Infrastructure as Code** | TypeScript IaC (`.railway/railway.ts` via `railway/iac` SDK — replaces deprecated `railway.toml`) | [.railway/railway.ts](.railway/railway.ts) |
| **Primary Database** | Railway Managed PostgreSQL 16 (private network `*.railway.internal`) | [packages/db/src/client.ts](packages/db/src/client.ts) |
| **Real-Time Backplane & Tickets** | Railway Managed Redis (dual-stack IPv6 `family: 0`) | [apps/sync-gateway/src/backplane.ts](apps/sync-gateway/src/backplane.ts) |
| **PDF Object Storage** | **Railway Storage Bucket** (native SigV4 client, virtual-hosted URLs, zero `@aws-sdk/*`) + **Railway Volume** fallback (`RAILWAY_VOLUME_MOUNT_PATH`) | [apps/api/src/storage.ts](apps/api/src/storage.ts) |
| **PDF Sanitization Worker** | Background Python `pdf-worker` consuming Railway Redis queue (`PyMuPDF` + `pikepdf` + `qpdf`) | [apps/pdf-worker/worker.py](apps/pdf-worker/worker.py) |
| **Distributed Tracing** | **Railway OpenTelemetry Tracing** (Node SDK + ESM hooks on `api` & `sync-gateway`, `@vercel/otel` on `web`) | `apps/*/src/tracing.ts`, `apps/web/src/instrumentation.ts` |
| **Feature Flags** | **Railway Feature Flags (Signals)** via `railway` TS SDK (`GET /api/v1/flags`) | [apps/api/src/feature-flags.ts](apps/api/src/feature-flags.ts) |
| **Edge Caching** | **Railway Edge CDN** (`cdn: { enabled: true, htmlCaching: "never", purgeOnDeploy: "all" }` on `web`) | [.railway/railway.ts](.railway/railway.ts) |
| **Zero-Downtime Deploys** | `overlapSeconds` + `drainingSeconds` + `/health` & `/api/health` checks + `SIGTERM` CRDT WAL flush | [.railway/railway.ts](.railway/railway.ts) |

---

## Step 1: Provision Infrastructure via Railway IaC

```bash
railway init --name lrqas-platform
railway config plan
railway config apply
```

## Step 2: Wire Railway Storage Bucket Credentials

```bash
railway bucket credentials --bucket pdf-storage --json

railway variable set \
  RAILWAY_BUCKET_NAME=<bucketName> \
  RAILWAY_BUCKET_ENDPOINT=<endpoint> \
  RAILWAY_BUCKET_REGION=<region> \
  RAILWAY_BUCKET_ACCESS_KEY_ID=<accessKeyId> \
  RAILWAY_BUCKET_SECRET_ACCESS_KEY=<secretAccessKey> \
  --service api

# Also set the same bucket credentials on pdf-worker
```

## Step 3: Bootstrap the Initial System Administrator (Zero Hardcoded Credentials)

LRQAS disables public self-registration and contains no default accounts. To provision the first **System Administrator** on an empty database:

```bash
railway variable set \
  BOOTSTRAP_ADMIN_EMAIL=admin@institution.edu \
  BOOTSTRAP_ADMIN_PASSWORD='<generate-16+-char-random-password>' \
  BOOTSTRAP_ADMIN_NAME='System Administrator' \
  BOOTSTRAP_ADMIN_MUST_CHANGE_PASSWORD=true \
  --service api
```

Once `api` boots and logs `[bootstrap] Provisioned initial SYSTEM_ADMIN account`, immediately delete the bootstrap password from Railway variables:

```bash
railway variable delete BOOTSTRAP_ADMIN_PASSWORD --service api --skip-deploys
```

Sign in as the System Administrator, set your personal password, and use the **User Management** console to provision and tag **Evaluators**, **Authors**, and **Editors**.

## Step 4: Configure Railway Feature Flags & Tracing

```bash
railway flag set strict-blind-review-enabled true --scope project:<project-id>
railway flag set flattened-pdf-export-enabled true --scope project:<project-id>
railway flag set max-concurrent-editors 100 --type number --scope project:<project-id>
```

## Step 5: Deploy & Verify

```bash
railway up --service sync-gateway --environment production --detach --json
railway up --service api --environment production --detach --json
railway up --service web --environment production --detach --json
```

Verify every endpoint:
- `GET https://<api-domain>/health` → confirms `platform: "LRQAS"`, `db: "postgres"`, `storage: "railway-bucket"`, `tracing: true`.
- `GET https://<sync-domain>/health` → confirms `backplane: "redis"`, `tracing: true`.
- `GET https://<web-domain>/api/health` → confirms `status: "ok"`.
