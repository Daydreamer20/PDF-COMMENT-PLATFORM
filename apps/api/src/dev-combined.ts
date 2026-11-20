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
import { LocalFsObjectStore } from "./storage.js";

/**
 * Combined local development runner: starts Core API (:4000) and Sync Gateway (:4001).
 * Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD in your local shell to
 * provision your initial System Administrator account (no hardcoded credentials).
 */
async function main() {
  const apiPort = Number(process.env.API_PORT ?? 4000);
  const syncPort = Number(process.env.SYNC_PORT ?? 4001);
  const host = process.env.HOST ?? "127.0.0.1";
  const redisUrl = process.env.REDIS_URL;

  const dataDir = path.resolve(process.cwd(), "../../.data");
  const conn = await createDbConnection({
    pgliteDir: process.env.PGLITE_DIR ?? path.join(dataDir, "pglite"),
  });
  const objectStore = new LocalFsObjectStore(path.join(dataDir, "blobs"));
  const ticketStore = redisUrl ? new RedisTicketStore(redisUrl) : new MemoryTicketStore();
  const backplane = redisUrl ? new RedisBackplane(redisUrl) : new MemoryBackplane();
  const distributedLock = redisUrl
    ? new RedisDistributedLock(redisUrl)
    : new MemoryDistributedLock();

  await bootstrapSystemAdminFromEnv(conn.db);

  const gateway = new PdfSyncGateway({
    db: conn.db,
    ticketStore,
    backplane,
    distributedLock,
  });
  const boundWsPort = await gateway.start({ port: syncPort, host });

  const wsPublicUrl = process.env.WS_PUBLIC_URL ?? `ws://127.0.0.1:${boundWsPort}`;
  const app = await createApiApp({
    db: conn.db,
    objectStore,
    ticketStore,
    backplane,
    wsPublicUrl,
    dbDriver: conn.driver,
  });

  await app.listen({ port: apiPort, host });
  console.log(
    `[lrqas] API running at http://${host}:${apiPort} | Sync WS at ${wsPublicUrl} (db=${conn.driver})`
  );

  const shutdown = async () => {
    await app.close();
    await gateway.stop();
    await distributedLock.close();
    await ticketStore.close();
    await backplane.close();
    await conn.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[lrqas] startup failed:", err);
  process.exit(1);
});
