import {
  bigint,
  bigserial,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  fullName: text("full_name").notNull(),
  avatarUrl: text("avatar_url"),
  systemRole: text("system_role").notNull().default("EVALUATOR"),
  evaluatorArea: text("evaluator_area"),
  isActive: boolean("is_active").notNull().default(true),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  defaultPrivacyMode: text("default_privacy_mode").notNull().default("FULL_NAME"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_sessions_user").on(table.userId)]
);

export const documents = pgTable("documents", {
  id: uuid("id").primaryKey(),
  ownerId: uuid("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  activeRevisionId: uuid("active_revision_id"),
  anonymityPolicy: text("anonymity_policy").notNull().default("STANDARD"),
  currentCommitSeq: integer("current_commit_seq").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const documentRevisions = pgTable(
  "document_revisions",
  {
    id: uuid("id").primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    revisionNumber: integer("revision_number").notNull(),
    sha256Hash: text("sha256_hash").notNull(),
    storageKey: text("storage_key").notNull(),
    byteSize: integer("byte_size").notNull(),
    pageCount: integer("page_count").notNull().default(1),
    pageDimensions: jsonb("page_dimensions").notNull().default([]),
    status: text("status").notNull().default("READY"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    releaseNote: text("release_note"),
    changedPages: jsonb("changed_pages").notNull().default([]),
    pageHashes: jsonb("page_hashes").notNull().default([]),
    uploadedByUserId: uuid("uploaded_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_revisions_doc").on(table.documentId)]
);

export const documentParticipants = pgTable(
  "document_participants",
  {
    id: uuid("id").primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * Opaque per-document actor ID emitted over WebSocket & stored in CRDT.
     * Prevents correlating anonymous users across different documents.
     */
    actorId: uuid("actor_id").notNull().unique(),
    role: text("role").notNull().default("COMMENTER"),
    privacyMode: text("privacy_mode").notNull().default("FULL_NAME"),
    assignedColor: text("assigned_color").notNull(),
    disambiguator: text("disambiguator"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("idx_participants_doc_user").on(table.documentId, table.userId),
    uniqueIndex("idx_participants_doc_actor").on(table.documentId, table.actorId),
  ]
);

export const documentYjsSnapshots = pgTable(
  "document_yjs_snapshots",
  {
    id: uuid("id").primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    stateBlob: bytea("state_blob").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_yjs_snapshots_doc_ver").on(table.documentId, table.version)]
);

export const documentYjsUpdates = pgTable(
  "document_yjs_updates",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    updateBlob: bytea("update_blob").notNull(),
    actorId: uuid("actor_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_yjs_updates_doc_seq").on(table.documentId, table.seq)]
);

export const suggestions = pgTable(
  "suggestions",
  {
    id: text("id").primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    revisionId: uuid("revision_id").notNull(),
    annotationId: text("annotation_id").notNull(),
    threadId: text("thread_id").notNull(),
    authorActorId: uuid("author_actor_id").notNull(),
    pageIndex: integer("page_index").notNull(),
    startChar: integer("start_char").notNull(),
    endChar: integer("end_char").notNull(),
    quadsJson: jsonb("quads_json").notNull().default([]),
    operation: text("operation").notNull(),
    originalText: text("original_text").notNull(),
    proposedText: text("proposed_text").notNull(),
    status: text("status").notNull().default("PENDING"),
    supersededById: text("superseded_by_id"),
    commitSeq: integer("commit_seq"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_suggestions_doc_page_span").on(
      table.documentId,
      table.pageIndex,
      table.startChar,
      table.endChar
    ),
  ]
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    realUserId: uuid("real_user_id"),
    actorId: uuid("actor_id"),
    action: text("action").notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_audit_doc").on(table.documentId)]
);

export const documentShareLinks = pgTable(
  "document_share_links",
  {
    id: uuid("id").primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    role: text("role").notNull().default("COMMENTER"),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_share_links_doc").on(table.documentId)]
);

export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_pw_reset_user").on(table.userId)]
);
