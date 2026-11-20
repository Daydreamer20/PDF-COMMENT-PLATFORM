import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import pg from "pg";
import { runMigrations } from "./migrations.js";
import * as schema from "./schema.js";

export type AppDb = NodePgDatabase<typeof schema> | PgliteDatabase<typeof schema>;

export interface DbConnection {
  db: AppDb;
  driver: "postgres" | "pglite";
  appliedMigrations: string[];
  rawExec: (sql: string) => Promise<void>;
  close: () => Promise<void>;
}

function resolvePgSslConfig(databaseUrl: string): boolean | { rejectUnauthorized: boolean } {
  const explicitMode = process.env.PGSSLMODE?.toLowerCase();
  if (explicitMode === "disable") return false;
  if (explicitMode === "require" || explicitMode === "verify-full") {
    return { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true" };
  }

  try {
    const parsed = new URL(databaseUrl);
    const sslParam = parsed.searchParams.get("sslmode")?.toLowerCase();
    if (sslParam === "disable") return false;
    if (sslParam === "require" || sslParam === "no-verify") {
      return { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true" };
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".railway.internal")
    ) {
      return false;
    }
    if (process.env.NODE_ENV === "production" || host.endsWith(".rlwy.net")) {
      return { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true" };
    }
  } catch {
    // Fallback to no SSL if URL cannot be parsed
  }
  return false;
}

/**
 * Creates a PostgreSQL connection and ensures versioned migrations are applied.
 * - Production (Railway Postgres): uses node-postgres Pool with advisory lock during migrations.
 * - Zero-config local dev & tests: runs real PostgreSQL 16 via PGlite.
 */
export async function createDbConnection(options?: {
  databaseUrl?: string;
  pgliteDir?: string;
  skipMigrations?: boolean;
}): Promise<DbConnection> {
  const databaseUrl = options?.databaseUrl ?? process.env.DATABASE_URL;

  if (databaseUrl && databaseUrl.startsWith("postgres")) {
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      ssl: resolvePgSslConfig(databaseUrl),
      max: Number(process.env.DB_POOL_MAX ?? 20),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    const db = drizzlePg(pool, { schema });

    let appliedMigrations: string[] = [];
    if (!options?.skipMigrations) {
      const client = await pool.connect();
      try {
        // Advisory lock serializes concurrent preDeploy / multi-replica startups cleanly
        await client.query("SELECT pg_advisory_lock(748392011)");
        appliedMigrations = await runMigrations({
          query: async (sql, params) => {
            const res = await client.query(sql, params);
            return { rows: res.rows as Array<Record<string, unknown>> };
          },
          exec: async (sql) => {
            await client.query(sql);
          },
        });
      } finally {
        await client.query("SELECT pg_advisory_unlock(748392011)").catch(() => { });
        client.release();
      }
    }

    return {
      db,
      driver: "postgres",
      appliedMigrations,
      rawExec: async (sql: string) => {
        await pool.query(sql);
      },
      close: async () => {
        await pool.end();
      },
    };
  }

  const pgliteDir = options?.pgliteDir ?? process.env.PGLITE_DIR ?? "memory://";
  if (pgliteDir !== "memory://") {
    fs.mkdirSync(path.resolve(pgliteDir), { recursive: true });
  }
  const client = pgliteDir === "memory://" ? new PGlite() : new PGlite(path.resolve(pgliteDir));
  await client.waitReady;

  let appliedMigrations: string[] = [];
  if (!options?.skipMigrations) {
    appliedMigrations = await runMigrations({
      query: async (sql, params) => {
        const res = await client.query(sql, params);
        return { rows: res.rows as Array<Record<string, unknown>> };
      },
      exec: async (sql) => {
        await client.exec(sql);
      },
    });
  }

  const db = drizzlePglite(client, { schema });
  return {
    db,
    driver: "pglite",
    appliedMigrations,
    rawExec: async (sql: string) => {
      await client.exec(sql);
    },
    close: async () => {
      await client.close();
    },
  };
}
