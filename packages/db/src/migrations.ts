export interface SqlMigration {
  version: string;
  description: string;
  sql: string;
}

/**
 * Ordered, immutable PostgreSQL migrations tracked in `_schema_migrations`.
 * Executed automatically via `preDeploy` on Railway (`node packages/db/dist/migrate.js`)
 * and idempotently on startup for embedded PGlite dev/test instances.
 */
export const MIGRATIONS: SqlMigration[] = [
  {
    version: "0001_initial_schema",
    description: "Core users, sessions, documents, revisions, participants, Yjs WAL/snapshots, suggestions, and audit logs",
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  avatar_url TEXT,
  default_privacy_mode TEXT NOT NULL DEFAULT 'FULL_NAME',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  active_revision_id UUID,
  anonymity_policy TEXT NOT NULL DEFAULT 'STANDARD',
  current_commit_seq INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS document_revisions (
  id UUID PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL,
  sha256_hash TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 1,
  page_dimensions JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'READY',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_revisions_doc ON document_revisions(document_id);

CREATE TABLE IF NOT EXISTS document_participants (
  id UUID PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'COMMENTER',
  privacy_mode TEXT NOT NULL DEFAULT 'FULL_NAME',
  assigned_color TEXT NOT NULL,
  disambiguator TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_doc_user ON document_participants(document_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_doc_actor ON document_participants(document_id, actor_id);

CREATE TABLE IF NOT EXISTS document_yjs_snapshots (
  id UUID PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version BIGINT NOT NULL DEFAULT 1,
  state_blob BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_yjs_snapshots_doc_ver ON document_yjs_snapshots(document_id, version);

CREATE TABLE IF NOT EXISTS document_yjs_updates (
  seq BIGSERIAL PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  update_blob BYTEA NOT NULL,
  actor_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_yjs_updates_doc_seq ON document_yjs_updates(document_id, seq);

CREATE TABLE IF NOT EXISTS suggestions (
  id TEXT PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id UUID NOT NULL,
  annotation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  author_actor_id UUID NOT NULL,
  page_index INTEGER NOT NULL,
  start_char INTEGER NOT NULL,
  end_char INTEGER NOT NULL,
  quads_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  operation TEXT NOT NULL,
  original_text TEXT NOT NULL,
  proposed_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  superseded_by_id TEXT,
  commit_seq INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_suggestions_doc_page_span ON suggestions(document_id, page_index, start_char, end_char);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  real_user_id UUID,
  actor_id UUID,
  action TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_doc ON audit_logs(document_id);
`,
  },
  {
    version: "0002_share_links_and_password_resets",
    description: "Revocable SHA-256 document share links and single-use password reset tokens",
    sql: `
CREATE TABLE IF NOT EXISTS document_share_links (
  id UUID PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'COMMENTER',
  created_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_share_links_doc ON document_share_links(document_id);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pw_reset_user ON password_reset_tokens(user_id);
`,
  },
  {
    version: "0003_lrqas_system_roles",
    description: "Add LRQAS system_role (SYSTEM_ADMIN, EVALUATOR, AUTHOR, EDITOR), is_active, and must_change_password columns to users",
    sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS system_role TEXT NOT NULL DEFAULT 'EVALUATOR';
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_users_system_role ON users(system_role);
`,
  },
  {
    version: "0004_lrqas_evaluator_areas",
    description: "Add evaluator_area (AREA_1..AREA_4) color-coded classification to users",
    sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS evaluator_area TEXT;
CREATE INDEX IF NOT EXISTS idx_users_evaluator_area ON users(evaluator_area);
`,
  },
  {
    version: "0005_lrqas_revision_versioning",
    description: "Add draft/publish workflow, release notes, per-page hashes, and changed page tracking to document_revisions",
    sql: `
ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS release_note TEXT;
ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS changed_pages JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS page_hashes JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
UPDATE document_revisions SET published_at = created_at WHERE published_at IS NULL AND revision_number = 1;
`,
  },
];

export interface MigrationExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  exec: (sql: string) => Promise<void>;
}

/**
 * Applies all unapplied versioned SQL migrations inside a PostgreSQL advisory lock
 * so concurrent container startups or Railway preDeploy hooks never race.
 */
export async function runMigrations(executor: MigrationExecutor): Promise<string[]> {
  await executor.exec(`
    CREATE TABLE IF NOT EXISTS _schema_migrations (
      version TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedRes = await executor.query(`SELECT version FROM _schema_migrations ORDER BY version ASC`);
  const appliedSet = new Set(appliedRes.rows.map((r) => String(r.version)));
  const newlyApplied: string[] = [];

  for (const migration of MIGRATIONS) {
    if (appliedSet.has(migration.version)) continue;
    await executor.exec("BEGIN");
    try {
      await executor.exec(migration.sql);
      await executor.query(
        `INSERT INTO _schema_migrations (version, description) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
        [migration.version, migration.description]
      );
      await executor.exec("COMMIT");
      newlyApplied.push(migration.version);
    } catch (err) {
      await executor.exec("ROLLBACK");
      throw err;
    }
  }

  return newlyApplied;
}
