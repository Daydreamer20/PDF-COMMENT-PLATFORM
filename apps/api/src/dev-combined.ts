import path from "node:path";
import { createDbConnection } from "@pdf-collab/db";
import {
  MemoryBackplane,
  MemoryTicketStore,
  PdfSyncGateway,
  RedisBackplane,
  RedisTicketStore,
} from "@pdf-collab/sync-gateway";
import { createApiApp } from "./app.js";
import { seedDemoWorkspace } from "./seed.js";
import { LocalFsObjectStore } from "./storage.js";

/**
 * Combined local development runner: starts Core API (:4000) and Sync Gateway (:4001)
 * sharing a single embedded PGlite / PostgreSQL instance and in-memory/Redis backplane.
 * For horizontally scaled production, run apps/api/src/server.ts and
 * apps/sync-gateway/src/server.ts independently with DATABASE_URL and REDIS_URL.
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

  const seeded = await seedDemoWorkspace(conn.db, objectStore);

  const gateway = new PdfSyncGateway({
    db: conn.db,
    ticketStore,
    backplane,
  });
  const boundWsPort = await gateway.start({ port: syncPort, host });

  const wsPublicUrl = process.env.WS_PUBLIC_URL ?? `ws://127.0.0.1:${boundWsPort}`;
  const app = await createApiApp({
    db: conn.db,
    objectStore,
    ticketStore,
    backplane,
    wsPublicUrl,
  });

  await app.listen({ port: apiPort, host });
  console.log(
    `[pdf-collab] API running at http://${host}:${apiPort} | Sync WS at ${wsPublicUrl}`
  );
  console.log(
    `[pdf-collab] DB driver=${conn.driver} | Seeded Sample Document ID: ${seeded.documentId}`
  );

  const shutdown = async () => {
    await app.close();
    await gateway.stop();
    await ticketStore.close();
    await backplane.close();
    await conn.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[pdf-collab] startup failed:", err);
  process.exit(1);
});
