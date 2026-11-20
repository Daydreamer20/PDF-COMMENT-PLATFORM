import http from "node:http";
import { createDbConnection } from "@pdf-collab/db";
import {
  MemoryBackplane,
  MemoryDistributedLock,
  MemoryTicketStore,
  RedisBackplane,
  RedisDistributedLock,
  RedisTicketStore,
} from "./backplane.js";
import { PdfSyncGateway } from "./gateway.js";

async function main() {
  // Railway injects PORT; SYNC_PORT remains supported for local overrides.
  const port = Number(process.env.PORT ?? process.env.SYNC_PORT ?? 4001);
  const host = process.env.HOST ?? "0.0.0.0";
  const redisUrl = process.env.REDIS_URL;

  if (process.env.NODE_ENV === "production" && !redisUrl) {
    console.warn(
      "[sync-gateway] WARNING: REDIS_URL is not set. Multi-service ticket exchange and cross-pod fanout require Redis on Railway."
    );
  }

  const conn = await createDbConnection();
  const ticketStore = redisUrl ? new RedisTicketStore(redisUrl) : new MemoryTicketStore();
  const backplane = redisUrl ? new RedisBackplane(redisUrl) : new MemoryBackplane();
  const distributedLock = redisUrl
    ? new RedisDistributedLock(redisUrl)
    : new MemoryDistributedLock();

  const gateway = new PdfSyncGateway({
    db: conn.db,
    ticketStore,
    backplane,
    distributedLock,
  });

  // Expose HTTP /health endpoint on the same PORT for Railway health checks & zero-downtime deploys
  const httpServer = http.createServer((req, res) => {
    if (req.url === "/health" || req.url === "/") {
      const stats = gateway.getStats();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          service: process.env.RAILWAY_SERVICE_NAME ?? "sync-gateway",
          environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.NODE_ENV ?? "development",
          replicaId: process.env.RAILWAY_REPLICA_ID ?? null,
          commitSha: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
          db: conn.driver,
          backplane: redisUrl ? "redis" : "memory",
          tracing: Boolean(
            process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_TRACES_EXPORTER
          ),
          ...stats,
          ts: Date.now(),
        })
      );
      return;
    }
    res.writeHead(426, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Upgrade Required" }));
  });

  await gateway.start({ server: httpServer });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });

  console.log(
    `[sync-gateway] listening on http://${host}:${port} (ws + /health, db=${conn.driver}, backplane=${redisUrl ? "redis" : "memory"})`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[sync-gateway] received ${signal}, flushing CRDT WAL and draining connections...`);
    await gateway.stop();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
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
  console.error("[sync-gateway] fatal startup error:", err);
  process.exit(1);
});
