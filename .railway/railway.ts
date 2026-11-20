import {
  bucket,
  defineRailway,
  group,
  postgres,
  preserve,
  project,
  redis,
  service,
} from "railway/iac";

/**
 * FolioSync — Production Railway Infrastructure as Code (.railway/railway.ts)
 *
 * 100% Railway-native stack (zero AWS dependencies):
 * - Managed PostgreSQL 16 + transactional versioned preDeploy migrations
 * - Managed Redis (dual-stack IPv6 tickets, rate limits, distributed compaction mutex, PDF ingest queue)
 * - Native Railway Storage Bucket (virtual-hosted SigV4 PDF storage)
 * - Sandboxed Python PDF Worker (`pdf-worker` consuming Railway Redis queue)
 * - Native OpenTelemetry Tracing (`api`, `sync-gateway`, `web`)
 * - Native Railway Feature Flags (Signals)
 * - Native Railway Edge CDN on `web` static assets
 */
export default defineRailway((ctx) => {
  const isProd = ctx.isEnvironment("production");

  // ---------- Data & Storage Layer ----------
  const db = postgres("postgres");
  const cache = redis("redis");
  const pdfBucket = bucket("pdf-storage", { region: "iad" });

  // ---------- Sandboxed Async PDF Ingestion Worker ----------
  const pdfWorker = service("pdf-worker", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "apps/pdf-worker/Dockerfile",
      watchPatterns: ["apps/pdf-worker/**"],
    },
    deploy: {
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
    },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
      RAILWAY_BUCKET_NAME: preserve(),
      RAILWAY_BUCKET_ENDPOINT: preserve(),
      RAILWAY_BUCKET_REGION: preserve(),
      RAILWAY_BUCKET_ACCESS_KEY_ID: preserve(),
      RAILWAY_BUCKET_SECRET_ACCESS_KEY: preserve(),
    },
  });

  // ---------- Real-Time CRDT & Presence WebSocket Gateway ----------
  const syncGateway = service("sync-gateway", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "apps/sync-gateway/Dockerfile",
      watchPatterns: [
        "apps/sync-gateway/**",
        "packages/db/**",
        "packages/shared-types/**",
        "packages/crdt-schema/**",
        "pnpm-lock.yaml",
      ],
    },
    deploy: {
      healthcheckPath: "/health",
      healthcheckTimeout: 120,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
      overlapSeconds: 15,
      drainingSeconds: 30,
    },
    tracing: {
      enabled: true,
    },
    env: {
      NODE_ENV: "production",
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    },
  });

  // ---------- Core REST Control Plane API ----------
  const api = service("api", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "apps/api/Dockerfile",
      watchPatterns: [
        "apps/api/**",
        "apps/sync-gateway/**",
        "packages/db/**",
        "packages/shared-types/**",
        "packages/crdt-schema/**",
        "pnpm-lock.yaml",
      ],
    },
    preDeploy: "node /app/packages/db/dist/migrate.js",
    deploy: {
      healthcheckPath: "/health",
      healthcheckTimeout: 120,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
      overlapSeconds: 15,
      drainingSeconds: 20,
    },
    tracing: {
      enabled: true,
    },
    env: {
      NODE_ENV: "production",
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
      EMBED_SYNC_GATEWAY: "false",
      PDF_WORKER_QUEUE_ENABLED: "true",
      COOKIE_SAME_SITE: "none",
      SEED_DEMO_DATA: isProd ? "false" : "true",
      RAILWAY_BUCKET_NAME: preserve(),
      RAILWAY_BUCKET_ENDPOINT: preserve(),
      RAILWAY_BUCKET_REGION: preserve(),
      RAILWAY_BUCKET_ACCESS_KEY_ID: preserve(),
      RAILWAY_BUCKET_SECRET_ACCESS_KEY: preserve(),
      RAILWAY_TOKEN: preserve(),
      WS_PUBLIC_URL: preserve(),
      CORS_ORIGIN: preserve(),
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    },
  });

  // ---------- Next.js 15 Collaborative PDF Studio ----------
  const web = service("web", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "apps/web/Dockerfile",
      watchPatterns: [
        "apps/web/**",
        "packages/shared-types/**",
        "packages/crdt-schema/**",
        "pnpm-lock.yaml",
      ],
    },
    deploy: {
      healthcheckPath: "/api/health",
      healthcheckTimeout: 120,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
      overlapSeconds: 15,
      drainingSeconds: 15,
    },
    tracing: {
      enabled: true,
    },
    cdn: {
      enabled: true,
      htmlCaching: "never",
      purgeOnDeploy: "all",
    },
    env: {
      NODE_ENV: "production",
      API_PUBLIC_URL: preserve(),
      API_INTERNAL_HOST: api.env.RAILWAY_PRIVATE_DOMAIN,
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    },
  });

  return project("foliosync-pdf-platform", {
    environments: ["production", "staging"],
    resources: [
      ...group("Data & Storage", [db, cache, pdfBucket]),
      ...group("Application Services", [web, api, syncGateway, pdfWorker]),
    ],
  });
});
