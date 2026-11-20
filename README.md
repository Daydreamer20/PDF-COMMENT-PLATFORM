# FolioSync — Real-Time Collaborative PDF Platform

A real-time collaborative PDF highlighting, threaded commenting, and content suggestion platform implementing:

1. **Dual-Channel Real-Time Sync (`apps/sync-gateway` + `packages/crdt-schema`):**
   - Durable annotations, threaded comments, and content change suggestions synchronized via **Yjs CRDT** over WebSockets with PostgreSQL WAL + snapshot compaction and client-side `y-indexeddb` offline persistence.
   - Ephemeral **60fps zoom-invariant named cursors** using normalized `[0, 1]` PDF page coordinates, 25 Hz client throttling, viewport spatial interest filtering, and zero-React-re-render `requestAnimationFrame` + `translate3d` interpolation.
2. **Identity & Server-Enforced Zero-Leakage Privacy (`apps/api/src/privacy-service.ts`):**
   - Session authentication with single-use 30s WebSocket tickets (`POST /api/v1/documents/:docId/ws-ticket`).
   - Live **Full Name ↔ Initials Only** toggle enforced **server-side** via opaque per-document `actorId` indirection and a real-time `DIRECTORY_PATCH` stream. Zero PII (`fullName`, `email`, `avatarUrl`) is persisted in CRDT binary logs or emitted over WebSockets when a participant is in `INITIALS_ONLY` mode. Automatic collision disambiguation handles identical initials (`AJ · 1`, `AJ · 2`).
3. **Hybrid Concurrency & Conflict Resolution (`packages/crdt-schema` + `apps/api/src/suggestion-occ-service.ts`):**
   - Overlapping highlights merge non-destructively with `mix-blend-mode: multiply` and area-sorted stacked hit-testing.
   - Comment threads apply a **Reply-Wins causal auto-reopen** rule for concurrent resolve-vs-reply races.
   - Competing overlapping content change suggestions are grouped via an **Interval Tree / Union-Find Conflict Cluster** engine and resolved atomically via **PostgreSQL Serializable Optimistic Concurrency Control (OCC)** (`ACCEPTED` / `CONFLICT_SUPERSEDED` + Rebase / `409 Conflict`).
4. **PDF Streaming & Export (`apps/api/src/export-service.ts` + `apps/pdf-worker`):**
   - HTTP `206 Partial Content` Range streaming for fast first-page paint on virtualized `PDF.js` Web Worker canvases (`isEvalSupported: false`).
   - Export as ISO 32000-2 annotated PDF (`/Highlight` + `/Text`) or flattened accepted-edits revision, plus a sandboxed Python `PyMuPDF` + `pikepdf` + `qpdf` worker in `apps/pdf-worker/`.

## Quick Start (Zero-Config Local Dev)

Uses embedded PostgreSQL 16 (PGlite), local content-addressed object storage, and an in-memory real-time backplane out of the box:

```bash
pnpm install
pnpm build
pnpm test

# Terminal 1: Start Core API (:4000) + Sync WebSocket Gateway (:4001)
pnpm dev:backend

# Terminal 2: Start Next.js 15 Studio Frontend (:3000)
pnpm dev:web
```

Open **two browser tabs** at `http://localhost:3000` and click two different Demo Collaborators (**Alice Johnson**, **Bob Smith**, or **Aaron James**) to test live named cursors, live privacy toggling, and competing OCC suggestions side-by-side.

## Production Infrastructure Mode (Docker Compose)

```bash
docker compose -f infra/docker-compose.yml up -d
DATABASE_URL=postgres://pdfcollab:pdfcollab_dev_password@127.0.0.1:5432/pdfcollab \
REDIS_URL=redis://127.0.0.1:6379 \
pnpm --filter @pdf-collab/api start
```
