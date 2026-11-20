import { z } from "zod";

export const SystemRoleSchema = z.enum(["SYSTEM_ADMIN", "EVALUATOR", "AUTHOR", "EDITOR"]);
export type SystemRole = z.infer<typeof SystemRoleSchema>;

export const SYSTEM_ROLE_LABELS: Record<SystemRole, string> = {
  SYSTEM_ADMIN: "System Admin",
  EVALUATOR: "Evaluator",
  AUTHOR: "Author",
  EDITOR: "Editor",
};

export const RoleSchema = z.enum(["OWNER", "EDITOR", "COMMENTER", "VIEWER"]);
export type Role = z.infer<typeof RoleSchema>;

export function defaultDocumentRoleForSystemRole(systemRole: SystemRole): Role {
  switch (systemRole) {
    case "SYSTEM_ADMIN":
      return "OWNER";
    case "EDITOR":
      return "EDITOR";
    case "AUTHOR":
      return "EDITOR";
    case "EVALUATOR":
    default:
      return "COMMENTER";
  }
}

export const PrivacyModeSchema = z.enum(["FULL_NAME", "INITIALS_ONLY"]);
export type PrivacyMode = z.infer<typeof PrivacyModeSchema>;

export const AnonymityPolicySchema = z.enum(["STANDARD", "STRICT_BLIND_REVIEW"]);
export type AnonymityPolicy = z.infer<typeof AnonymityPolicySchema>;

export const AnnotationTypeSchema = z.enum([
  "HIGHLIGHT",
  "UNDERLINE",
  "STRIKETHROUGH",
  "AREA_NOTE",
  "SUGGESTION_ANCHOR",
]);
export type AnnotationType = z.infer<typeof AnnotationTypeSchema>;

export const ThreadStatusSchema = z.enum(["OPEN", "RESOLVED"]);
export type ThreadStatus = z.infer<typeof ThreadStatusSchema>;

export const SuggestionOperationSchema = z.enum(["REPLACE", "DELETE", "INSERT"]);
export type SuggestionOperation = z.infer<typeof SuggestionOperationSchema>;

export const SuggestionStatusSchema = z.enum([
  "PENDING",
  "ACCEPTED",
  "REJECTED",
  "CONFLICT_SUPERSEDED",
]);
export type SuggestionStatus = z.infer<typeof SuggestionStatusSchema>;

export const NormalizedQuadSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});
export type NormalizedQuad = z.infer<typeof NormalizedQuadSchema>;

export const HybridPdfAnchorSchema = z.object({
  pdfRevisionId: z.string().min(1),
  pageIndex: z.number().int().min(0),
  pageRotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  quads: z.array(NormalizedQuadSchema).min(1),
  textPosition: z.object({
    startChar: z.number().int().min(0),
    endChar: z.number().int().min(0),
  }),
  textQuote: z.object({
    exact: z.string(),
    prefix: z.string().default(""),
    suffix: z.string().default(""),
  }),
});
export type HybridPdfAnchor = z.infer<typeof HybridPdfAnchorSchema>;

/**
 * Privacy-projected participant profile transmitted over the wire.
 * NEVER includes raw userId or email. In INITIALS_ONLY mode, displayName is
 * strictly initials (+ optional collision disambiguator) and avatarUrl is null.
 */
export const ProjectedActorProfileSchema = z.object({
  actorId: z.string().min(1),
  displayName: z.string().min(1),
  initials: z.string().min(1).max(4),
  avatarUrl: z.string().nullable(),
  color: z.string().min(4),
  disambiguator: z.string().nullable(),
  role: RoleSchema,
  isAnonymous: z.boolean(),
});
export type ProjectedActorProfile = z.infer<typeof ProjectedActorProfileSchema>;

export const ActiveToolSchema = z.enum(["SELECT", "HIGHLIGHT", "COMMENT", "SUGGEST"]);
export type ActiveTool = z.infer<typeof ActiveToolSchema>;

export const PresenceCursorPayloadSchema = z.object({
  actorId: z.string().min(1),
  pageIndex: z.number().int().min(0).nullable(),
  normX: z.number().min(0).max(1).nullable(),
  normY: z.number().min(0).max(1).nullable(),
  selectionQuads: z.array(NormalizedQuadSchema).max(64).optional(),
  activeTool: ActiveToolSchema.default("SELECT"),
  viewportPages: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  idle: z.boolean().default(false),
  updatedAt: z.number(),
});
export type PresenceCursorPayload = z.infer<typeof PresenceCursorPayloadSchema>;

export const DirectoryEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("DIRECTORY_SNAPSHOT"),
    profiles: z.array(ProjectedActorProfileSchema),
    selfActorId: z.string(),
    selfPrivacyMode: PrivacyModeSchema,
    anonymityPolicy: AnonymityPolicySchema,
  }),
  z.object({
    type: z.literal("DIRECTORY_PATCH"),
    profile: ProjectedActorProfileSchema,
  }),
  z.object({
    type: z.literal("PRESENCE_REMOVE"),
    actorId: z.string(),
  }),
  z.object({
    type: z.literal("SUGGESTION_STATE_CHANGED"),
    suggestionId: z.string(),
    status: SuggestionStatusSchema,
    supersededById: z.string().nullable(),
    commitSeq: z.number().int().nullable(),
    affectedIds: z.array(z.string()).default([]),
  }),
]);
export type DirectoryEvent = z.infer<typeof DirectoryEventSchema>;

export const ROLE_RANK: Record<Role, number> = {
  VIEWER: 0,
  COMMENTER: 1,
  EDITOR: 2,
  OWNER: 3,
};

export function canAnnotate(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.COMMENTER;
}

export function canAcceptSuggestions(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.EDITOR;
}

export function canManageDocument(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.OWNER;
}
