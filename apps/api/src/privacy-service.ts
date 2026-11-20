import crypto from "node:crypto";
import {
  and,
  type AppDb,
  auditLogs,
  documentParticipants,
  documents,
  eq,
  users,
} from "@pdf-collab/db";
import {
  COLLABORATOR_PALETTE,
  extractInitials,
  getEvaluatorAreaMeta,
  ROLE_RANK,
  type AnonymityPolicy,
  type PrivacyMode,
  type ProjectedActorProfile,
  type Role,
} from "@pdf-collab/shared-types";
import {
  docBackplaneChannel,
  projectParticipantProfile,
  type IRealtimeBackplane,
} from "@pdf-collab/sync-gateway";

export interface ParticipantRecord {
  id: string;
  documentId: string;
  userId: string;
  actorId: string;
  role: Role;
  privacyMode: PrivacyMode;
  assignedColor: string;
  disambiguator: string | null;
}

/**
 * Strictly verifies explicit ACL membership in `document_participants`.
 * Returns null if the user has not been invited or redeemed a share link
 * (never auto-enrolls unauthorized users).
 */
export async function getDocumentParticipant(
  db: AppDb,
  documentId: string,
  userId: string
): Promise<ParticipantRecord | null> {
  const rows = await db
    .select()
    .from(documentParticipants)
    .where(
      and(
        eq(documentParticipants.documentId, documentId),
        eq(documentParticipants.userId, userId)
      )
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return {
    id: row.id,
    documentId: row.documentId,
    userId: row.userId,
    actorId: row.actorId,
    role: row.role as Role,
    privacyMode: row.privacyMode as PrivacyMode,
    assignedColor: row.assignedColor,
    disambiguator: row.disambiguator,
  };
}

export function hasMinimumRole(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

/**
 * Ensures a user has a document-scoped opaque actorId, distinct color,
 * and automatic initials collision disambiguation (e.g., "AJ · 1" vs "AJ · 2").
 */
export async function ensureDocumentParticipant(
  db: AppDb,
  input: {
    documentId: string;
    userId: string;
    role?: Role;
    privacyMode?: PrivacyMode;
  }
): Promise<ParticipantRecord> {
  const existing = await db
    .select()
    .from(documentParticipants)
    .where(
      and(
        eq(documentParticipants.documentId, input.documentId),
        eq(documentParticipants.userId, input.userId)
      )
    )
    .limit(1);

  if (existing[0]) {
    return {
      id: existing[0].id,
      documentId: existing[0].documentId,
      userId: existing[0].userId,
      actorId: existing[0].actorId,
      role: existing[0].role as Role,
      privacyMode: existing[0].privacyMode as PrivacyMode,
      assignedColor: existing[0].assignedColor,
      disambiguator: existing[0].disambiguator,
    };
  }

  const [userRow] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1);
  if (!userRow) throw new Error("User not found");

  const existingParticipants = await db
    .select({
      id: documentParticipants.id,
      userId: documentParticipants.userId,
      assignedColor: documentParticipants.assignedColor,
      disambiguator: documentParticipants.disambiguator,
      fullName: users.fullName,
    })
    .from(documentParticipants)
    .innerJoin(users, eq(documentParticipants.userId, users.id))
    .where(eq(documentParticipants.documentId, input.documentId));

  const myInitials = extractInitials(userRow.fullName);
  const colliding = existingParticipants.filter((p) => extractInitials(p.fullName) === myInitials);

  let disambiguator: string | null = null;
  if (colliding.length > 0) {
    // Retroactively tag the first participant with "1" if untagged
    const first = colliding[0];
    if (first && !first.disambiguator) {
      await db
        .update(documentParticipants)
        .set({ disambiguator: "1" })
        .where(eq(documentParticipants.id, first.id));
    }
    disambiguator = String(colliding.length + 1);
  }

  const areaMeta = getEvaluatorAreaMeta(userRow.evaluatorArea);
  const usedColors = new Set(existingParticipants.map((p) => p.assignedColor));
  const assignedColor = areaMeta
    ? areaMeta.accentHex
    : (COLLABORATOR_PALETTE.find((c) => !usedColors.has(c)) ??
      COLLABORATOR_PALETTE[existingParticipants.length % COLLABORATOR_PALETTE.length]);

  const id = crypto.randomUUID();
  const actorId = crypto.randomUUID();
  const role: Role = input.role ?? "COMMENTER";
  const privacyMode: PrivacyMode =
    input.privacyMode ?? (userRow.defaultPrivacyMode as PrivacyMode) ?? "FULL_NAME";

  await db.insert(documentParticipants).values({
    id,
    documentId: input.documentId,
    userId: input.userId,
    actorId,
    role,
    privacyMode,
    assignedColor,
    disambiguator,
  });

  return {
    id,
    documentId: input.documentId,
    userId: input.userId,
    actorId,
    role,
    privacyMode,
    assignedColor,
    disambiguator,
  };
}

export async function getProjectedDirectoryForDocument(
  db: AppDb,
  documentId: string
): Promise<{ anonymityPolicy: AnonymityPolicy; profiles: ProjectedActorProfile[] }> {
  const [docRow] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1);

  const anonymityPolicy = (docRow?.anonymityPolicy as AnonymityPolicy) ?? "STANDARD";

  const rows = await db
    .select({
      actorId: documentParticipants.actorId,
      role: documentParticipants.role,
      privacyMode: documentParticipants.privacyMode,
      assignedColor: documentParticipants.assignedColor,
      disambiguator: documentParticipants.disambiguator,
      fullName: users.fullName,
      avatarUrl: users.avatarUrl,
      evaluatorArea: users.evaluatorArea,
    })
    .from(documentParticipants)
    .innerJoin(users, eq(documentParticipants.userId, users.id))
    .where(eq(documentParticipants.documentId, documentId));

  return {
    anonymityPolicy,
    profiles: rows.map((r) =>
      projectParticipantProfile({
        actorId: r.actorId,
        fullName: r.fullName,
        avatarUrl: r.avatarUrl,
        role: r.role as Role,
        privacyMode: r.privacyMode as PrivacyMode,
        anonymityPolicy,
        assignedColor: r.assignedColor,
        disambiguator: r.disambiguator,
        evaluatorArea: r.evaluatorArea,
      })
    ),
  };
}

/**
 * Updates a participant's live privacy mode (FULL_NAME <-> INITIALS_ONLY),
 * logs an audit record, and broadcasts a zero-PII DIRECTORY_PATCH event
 * over the backplane so all connected clients update cursors & past comments
 * in <100ms without dropping their WebSocket connection.
 */
export async function updateParticipantPrivacyMode(
  db: AppDb,
  backplane: IRealtimeBackplane,
  input: {
    documentId: string;
    userId: string;
    privacyMode: PrivacyMode;
    alsoUpdateDefault?: boolean;
  }
): Promise<ProjectedActorProfile> {
  const [docRow] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, input.documentId))
    .limit(1);
  if (!docRow) throw new Error("Document not found");

  const [part] = await db
    .select()
    .from(documentParticipants)
    .where(
      and(
        eq(documentParticipants.documentId, input.documentId),
        eq(documentParticipants.userId, input.userId)
      )
    )
    .limit(1);
  if (!part) throw new Error("Participant not found for document");

  await db
    .update(documentParticipants)
    .set({ privacyMode: input.privacyMode })
    .where(eq(documentParticipants.id, part.id));

  if (input.alsoUpdateDefault) {
    await db
      .update(users)
      .set({ defaultPrivacyMode: input.privacyMode })
      .where(eq(users.id, input.userId));
  }

  const [userRow] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1);
  if (!userRow) throw new Error("User not found");

  const projected = projectParticipantProfile({
    actorId: part.actorId,
    fullName: userRow.fullName,
    avatarUrl: userRow.avatarUrl,
    role: part.role as Role,
    privacyMode: input.privacyMode,
    anonymityPolicy: docRow.anonymityPolicy as AnonymityPolicy,
    assignedColor: part.assignedColor,
    disambiguator: part.disambiguator,
    evaluatorArea: userRow.evaluatorArea,
  });

  await db.insert(auditLogs).values({
    documentId: input.documentId,
    realUserId: input.userId,
    actorId: part.actorId,
    action: "PRIVACY_MODE_CHANGED",
    metadata: { privacyMode: input.privacyMode },
  });

  await backplane.publish(docBackplaneChannel(input.documentId), {
    kind: "DIRECTORY_EVENT",
    documentId: input.documentId,
    originNodeId: "api-control-plane",
    event: {
      type: "DIRECTORY_PATCH",
      profile: projected,
    },
  });

  return projected;
}
