import { createDbConnection } from "./client.js";

/**
 * Standalone Railway preDeploy migration CLI:
 *   node packages/db/dist/migrate.js
 */
async function main() {
  const conn = await createDbConnection();
  try {
    console.log(
      `[db:migrate] driver=${conn.driver} applied=${conn.appliedMigrations.length > 0 ? conn.appliedMigrations.join(", ") : "up-to-date"}`
    );
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("[db:migrate] failed:", err);
  process.exit(1);
});
