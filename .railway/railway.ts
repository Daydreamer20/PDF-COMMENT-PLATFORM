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
 * LRQAS — Learning Resource Quality Assurance System
 * Production Railway Infrastructure as Code (.railway/railway.ts)
 */
export default defineRailway(() => {
  const db = postgres("postgres");
  const cache = redis("redis");
  const pdfBucket = bucket("pdf-storage", { region: "sin" });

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

  return project("lrqas-platform", {
    environments: ["production", "staging"],
    resources: [
      ...group("Data & Storage", [db, cache, pdfBucket]),
      ...group("Application Services", [web, api, syncGateway, pdfWorker]),
    ],
  });
});
