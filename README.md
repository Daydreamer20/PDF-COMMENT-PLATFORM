# LRQAS — Learning Resource Quality Assurance System

A production-grade institutional platform for collaborative learning resource PDF quality evaluation, blind peer review, threaded feedback, and controlled revision approval.

## Core Architecture

1. **Institutional Role-Based Governance (`apps/api` + `apps/web`):**
   - **No public self-registration** and **zero hardcoded credentials or mock data**.
   - Initial **System Administrator** account is bootstrapped strictly from runtime environment variables (`BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`) when zero admins exist, with forced personal password setup on first login.
   - Only the **System Administrator** can provision user accounts, tag users as **Evaluator**, **Author**, **Editor**, or **System Admin**, issue temporary password resets, or suspend/revoke accounts.
2. **Dual-Channel Real-Time Collaboration (`apps/sync-gateway` + `packages/crdt-schema`):**
   - Durable highlights, threaded evaluation comments, and content change suggestions synchronized via **Yjs CRDT** over WebSockets with PostgreSQL WAL + snapshot compaction and client-side `y-indexeddb` offline persistence.
   - Ephemeral **60fps zoom-invariant named cursors** using normalized `[0, 1]` PDF page coordinates, 25 Hz client throttling, viewport spatial interest filtering, and `requestAnimationFrame` + `translate3d` interpolation.
3. **Server-Enforced Zero-Leakage Blind Evaluation Privacy (`apps/api/src/privacy-service.ts`):**
   - Session authentication with single-use 30s WebSocket tickets (`POST /api/v1/documents/:docId/ws-ticket`).
   - Live **Full Name ↔ Initials Only** toggle enforced **server-side** via opaque per-document `actorId` indirection and a real-time `DIRECTORY_PATCH` stream. Zero PII (`fullName`, `email`, `avatarUrl`) is persisted in CRDT binary logs or emitted over WebSockets in `INITIALS_ONLY` / `STRICT_BLIND_REVIEW` mode.
4. **Hybrid Concurrency & Conflict Resolution (`packages/crdt-schema` + `apps/api/src/suggestion-occ-service.ts`):**
   - Overlapping highlights merge non-destructively with `mix-blend-mode: multiply` and area-sorted stacked hit-testing.
   - Comment threads apply a **Reply-Wins causal auto-reopen** rule for concurrent resolve-vs-reply races.
   - Competing overlapping content change suggestions are grouped via an **Interval Tree / Union-Find Conflict Cluster** engine and resolved atomically via **PostgreSQL Serializable Optimistic Concurrency Control (OCC)** (`ACCEPTED` / `CONFLICT_SUPERSEDED` + Rebase / `409 Conflict`).
5. **PDF Sanitization, Range Streaming & Export (`apps/api/src/export-service.ts` + `apps/pdf-worker`):**
   - Sandboxed Python `PyMuPDF` + `pikepdf` + `qpdf` worker strips embedded JavaScript and linearizes PDFs for HTTP `206 Partial Content` Range streaming on virtualized `PDF.js` Web Worker canvases (`isEvalSupported: false`).
   - Export as ISO 32000-2 annotated PDF (`/Highlight` + `/Text`) or flattened accepted-edits revision.

## Local Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test

# Bootstrap initial System Admin via environment variables (never hardcoded):
# BOOTSTRAP_ADMIN_EMAIL=admin@institution.edu
# BOOTSTRAP_ADMIN_PASSWORD=<12+ char strong password>
# BOOTSTRAP_ADMIN_NAME="System Administrator"

# Terminal 1: Start Core API (:4000) + Sync WebSocket Gateway (:4001)
pnpm dev:backend

# Terminal 2: Start Next.js 15 Frontend (:3000)
pnpm dev:web
```

See [DEPLOY_RAILWAY.md](DEPLOY_RAILWAY.md) for the 100% Railway-native production deployment guide.
