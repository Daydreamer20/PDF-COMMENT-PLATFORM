import crypto from "node:crypto";
import { type AppDb, eq, users } from "@pdf-collab/db";
import { hashPassword } from "./auth.js";

/**
 * Production-grade zero-hardcoded-credentials System Admin bootstrap.
 *
 * Reads BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD exclusively from
 * runtime environment variables. Runs ONLY if no SYSTEM_ADMIN exists in PostgreSQL.
 * Unset BOOTSTRAP_ADMIN_PASSWORD immediately after initial provisioning.
 */
export async function bootstrapSystemAdminFromEnv(db: AppDb): Promise<boolean> {
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  const fullName = process.env.BOOTSTRAP_ADMIN_NAME?.trim() || "System Administrator";

  if (!email || !password) {
    return false;
  }

  if (password.length < 12) {
    throw new Error(
      "BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters for production security."
    );
  }

  const existingAdmins = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.systemRole, "SYSTEM_ADMIN"))
    .limit(1);

  if (existingAdmins.length > 0) {
    return false;
  }

  const mustChangePassword = process.env.BOOTSTRAP_ADMIN_MUST_CHANGE_PASSWORD !== "false";

  await db
    .insert(users)
    .values({
      id: crypto.randomUUID(),
      email,
      passwordHash: hashPassword(password),
      fullName,
      avatarUrl: null,
      systemRole: "SYSTEM_ADMIN",
      isActive: true,
      mustChangePassword,
      defaultPrivacyMode: "FULL_NAME",
    })
    .onConflictDoNothing();

  console.log(`[bootstrap] Provisioned initial SYSTEM_ADMIN account (${email}).`);
  return true;
}
