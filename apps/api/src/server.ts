import path from "node:path";
import { createDbConnection } from "@pdf-collab/db";
import {
  MemoryBackplane,
  MemoryDistributedLock,
  MemoryTicketStore,
  PdfSyncGateway,
  RedisBackplane,
  RedisDistributedLock,
  RedisTicketStore,
} from "@pdf-collab/sync-gateway";
import { createApiApp } from "./app.js";
import { bootstrapSystemAdminFromEnv } from "./bootstrap-admin.js";
import { RailwayFeatureFlagsService } from "./feature-flags.js";
import { NoopPdfIngestQueue, RedisPdfIngestQueue } from "./pdf-queue.js";
import { MemoryRateLimiter, RedisRateLimiter } from "./rate-limit.js";
import { createObjectStoreFromEnv } from "./storage.js";

/**
 * LRQAS Production API Control Plane entrypoint (100% Railway-native, zero mock data).
 */
async function main() {
  const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);
  const host = process.env.HOST ?? "0.0.0.0";
  const redisUrl = process.env.REDIS_URL;
  const embedSync = process.env.EMBED_SYNC_GATEWAY === "true";
  const enablePdfWorkerQueue =
    Boolean(redisUrl) && process.env.PDF_WORKER_QUEUE_ENABLED === "true";

  const defaultDataDir =
    process.env.RAILWAY_VOLUME_MOUNT_PATH ??
    process.env.DATA_DIR ??
    path.resolve(process.cwd(), "../../.data");
  const conn = await createDbConnection({
    pgliteDir: process.env.PGLITE_DIR ?? path.join(defaultDataDir, "pglite"),
  });
  const objectStore = createObjectStoreFromEnv(path.join(defaultDataDir, "blobs"));
  const ticketStore = redisUrl ? new RedisTicketStore(redisUrl) : new MemoryTicketStore();
  const backplane = redisUrl ? new RedisBackplane(redisUrl) : new MemoryBackplane();
  const rateLimiter = redisUrl ? new RedisRateLimiter(redisUrl) : new MemoryRateLimiter();
  const pdfQueue =
    enablePdfWorkerQueue && redisUrl
      ? new RedisPdfIngestQueue(redisUrl)
      : new NoopPdfIngestQueue();
  const distributedLock = redisUrl
    ? new RedisDistributedLock(redisUrl)
    : new MemoryDistributedLock();

  const featureFlags = new RailwayFeatureFlagsService();
  await featureFlags.init();

  // Optional one-time initial System Admin creation strictly from runtime env vars
  await bootstrapSystemAdminFromEnv(conn.db);

  let wsPublicUrl = process.env.WS_PUBLIC_URL;
  if (!wsPublicUrl && embedSync && process.env.RAILWAY_PUBLIC_DOMAIN) {
    wsPublicUrl = `wss://${process.env.RAILWAY_PUBLIC_DOMAIN}/ws`;
  }
  if (!wsPublicUrl) {
    wsPublicUrl = embedSync ? `ws://127.0.0.1:${port}/ws` : "ws://127.0.0.1:4001";
  }

  const app = await createApiApp({
    db: conn.db,
    objectStore,
    ticketStore,
    backplane,
    featureFlags,
    rateLimiter,
    pdfQueue,
    wsPublicUrl,
    dbDriver: conn.driver,
    embeddedSync: embedSync,
  });

  let embeddedGateway: PdfSyncGateway | null = null;
  if (embedSync) {
    embeddedGateway = new PdfSyncGateway({
      db: conn.db,
      ticketStore,
      backplane,
      distributedLock,
    });
    await embeddedGateway.start({ server: app.server, path: "/ws" });
  }

  await app.listen({ port, host });
  console.log(
    `[lrqas-api] listening on http://${host}:${port} (db=${conn.driver}, storage=${objectStore.driver}, pdfQueue=${pdfQueue.enabled ? "redis" : "inline"}, flags=${featureFlags.activeProvider}, embeddedSync=${embedSync})`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[lrqas-api] received ${signal}, shutting down cleanly...`);
    featureFlags.close();
    if (embeddedGateway) {
      await embeddedGateway.stop();
    }
    await app.close();
    await pdfQueue.close();
    await rateLimiter.close();
    await distributedLock.close();
    await ticketStore.close();
    await backplane.close();
    await conn.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[lrqas-api] fatal error:", err);
  process.exit(1);
});
