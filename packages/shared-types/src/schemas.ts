import { z } from "zod";

export const SystemRoleSchema = z.enum(["SYSTEM_ADMIN", "EVALUATOR", "AUTHOR", "EDITOR"]);
export type SystemRole = z.infer<typeof SystemRoleSchema>;

export const SYSTEM_ROLE_LABELS: Record<SystemRole, string> = {
  SYSTEM_ADMIN: "System Admin",
  EVALUATOR: "Evaluator",
  AUTHOR: "Author",
  EDITOR: "Editor",
};

export const EvaluatorAreaSchema = z.enum(["AREA_1", "AREA_2", "AREA_3", "AREA_4"]);
export type EvaluatorArea = z.infer<typeof EvaluatorAreaSchema>;

export interface EvaluatorAreaMeta {
  code: EvaluatorArea;
  shortLabel: string;
  compactCode: string;
  name: string;
  fullLabel: string;
  /** Solid high-contrast color for badges, avatars, pins, borders & live cursors */
  accentHex: string;
  /** Translucent-friendly highlight fill for PDF text overlays */
  highlightHex: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
}

export const EVALUATOR_AREAS: Record<EvaluatorArea, EvaluatorAreaMeta> = {
  AREA_1: {
    code: "AREA_1",
    shortLabel: "Area 1",
    compactCode: "A1",
    name: "Curriculum Alignment",
    fullLabel: "Area 1 — Curriculum Alignment",
    accentHex: "#2563EB",
    highlightHex: "#93C5FD",
    badgeBg: "#EFF6FF",
    badgeText: "#1D4ED8",
    badgeBorder: "#BFDBFE",
  },
  AREA_2: {
    code: "AREA_2",
    shortLabel: "Area 2",
    compactCode: "A2",
    name: "Content",
    fullLabel: "Area 2 — Content",
    accentHex: "#059669",
    highlightHex: "#6EE7B7",
    badgeBg: "#ECFDF5",
    badgeText: "#047857",
    badgeBorder: "#A7F3D0",
  },
  AREA_3: {
    code: "AREA_3",
    shortLabel: "Area 3",
    compactCode: "A3",
    name: "Lesson Design",
    fullLabel: "Area 3 — Lesson Design",
    accentHex: "#D97706",
    highlightHex: "#FDE047",
    badgeBg: "#FFFBEB",
    badgeText: "#B45309",
    badgeBorder: "#FDE68A",
  },
  AREA_4: {
    code: "AREA_4",
    shortLabel: "Area 4",
    compactCode: "A4",
    name: "Language",
    fullLabel: "Area 4 — Language",
    accentHex: "#9333EA",
    highlightHex: "#D8B4FE",
    badgeBg: "#FAF5FF",
    badgeText: "#7E22CE",
    badgeBorder: "#E9D5FF",
  },
};

export const EVALUATOR_AREA_LIST: readonly EvaluatorAreaMeta[] = [
  EVALUATOR_AREAS.AREA_1,
  EVALUATOR_AREAS.AREA_2,
  EVALUATOR_AREAS.AREA_3,
  EVALUATOR_AREAS.AREA_4,
];

export function getEvaluatorAreaMeta(
  area: EvaluatorArea | string | null | undefined
): EvaluatorAreaMeta | null {
  if (!area) return null;
  if (area in EVALUATOR_AREAS) {
    return EVALUATOR_AREAS[area as EvaluatorArea];
  }
  return null;
}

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
  evaluatorArea: EvaluatorAreaSchema.nullable().default(null),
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

export const RevisionSummarySchema = z.object({
  id: z.string().uuid(),
  revisionNumber: z.number().int().min(1),
  status: z.enum(["PROCESSING", "READY", "FAILED"]),
  isPublished: z.boolean(),
  publishedAt: z.string().nullable(),
  releaseNote: z.string().nullable(),
  changedPages: z.array(z.number().int().min(0)).default([]),
  pageCount: z.number().int().min(1),
  pageDimensions: z.array(z.object({ width: z.number(), height: z.number() })),
  byteSize: z.number().int().min(0),
  createdAt: z.string(),
});
export type RevisionSummary = z.infer<typeof RevisionSummarySchema>;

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
  z.object({
    type: z.literal("REVISION_PUBLISHED"),
    revisionId: z.string(),
    revisionNumber: z.number().int().min(1),
    changedPages: z.array(z.number().int().min(0)).default([]),
    releaseNote: z.string().nullable().default(null),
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
