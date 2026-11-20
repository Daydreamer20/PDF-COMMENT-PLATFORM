import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type AppDb, eq, sessions, users } from "@pdf-collab/db";
import type { EvaluatorArea, PrivacyMode, SystemRole } from "@pdf-collab/shared-types";

export const SESSION_COOKIE_NAME = "lrqas_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  systemRole: SystemRole;
  evaluatorArea: EvaluatorArea | null;
  isActive: boolean;
  mustChangePassword: boolean;
  defaultPrivacyMode: PrivacyMode;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, expectedHex] = storedHash.split(":");
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.byteLength !== expected.byteLength) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export async function createSession(
  db: AppDb,
  userId: string
): Promise<{ sessionId: string; expiresAt: Date }> {
  const sessionId = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.insert(sessions).values({
    id: sessionId,
    userId,
    expiresAt,
  });
  return { sessionId, expiresAt };
}

function resolveCookieSettings(): { sameSite: "lax" | "none" | "strict"; secure: boolean } {
  const isProd = process.env.NODE_ENV === "production";
  const configured = process.env.COOKIE_SAME_SITE?.toLowerCase();
  if (configured === "none") {
    return { sameSite: "none", secure: true };
  }
  if (configured === "strict") {
    return { sameSite: "strict", secure: isProd };
  }
  if (configured === "lax") {
    return { sameSite: "lax", secure: isProd };
  }
  return isProd ? { sameSite: "none", secure: true } : { sameSite: "lax", secure: false };
}

export function setSessionCookie(reply: FastifyReply, sessionId: string, expiresAt: Date): void {
  const { sameSite, secure } = resolveCookieSettings();
  reply.setCookie(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    sameSite,
    secure,
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  const { sameSite, secure } = resolveCookieSettings();
  reply.clearCookie(SESSION_COOKIE_NAME, { path: "/", sameSite, secure });
}

export async function resolveSessionUser(
  db: AppDb,
  request: FastifyRequest
): Promise<AuthenticatedUser | null> {
  const cookieToken = request.cookies?.[SESSION_COOKIE_NAME];
  const headerToken = request.headers["x-session-token"];
  const sessionId =
    typeof headerToken === "string" && headerToken.length > 0
      ? headerToken
      : typeof cookieToken === "string" && cookieToken.length > 0
        ? cookieToken
        : null;

  if (!sessionId) return null;

  const rows = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      userId: users.id,
      email: users.email,
      fullName: users.fullName,
      avatarUrl: users.avatarUrl,
      systemRole: users.systemRole,
      evaluatorArea: users.evaluatorArea,
      isActive: users.isActive,
      mustChangePassword: users.mustChangePassword,
      defaultPrivacyMode: users.defaultPrivacyMode,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.id, sessionId))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  if (!row.isActive || new Date(row.expiresAt).getTime() < Date.now()) {
    await db.delete(sessions).where(eq(sessions.id, sessionId));
    return null;
  }

  return {
    id: row.userId,
    email: row.email,
    fullName: row.fullName,
    avatarUrl: row.avatarUrl,
    systemRole: (row.systemRole as SystemRole) ?? "EVALUATOR",
    evaluatorArea: (row.evaluatorArea as EvaluatorArea | null) ?? null,
    isActive: row.isActive,
    mustChangePassword: row.mustChangePassword,
    defaultPrivacyMode: (row.defaultPrivacyMode as PrivacyMode) ?? "FULL_NAME",
  };
}
