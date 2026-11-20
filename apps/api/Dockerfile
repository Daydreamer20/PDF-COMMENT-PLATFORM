# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.33.4 --activate
WORKDIR /app

# ---------- Build Stage ----------
FROM base AS builder
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY packages/crdt-schema/package.json packages/crdt-schema/
COPY packages/db/package.json packages/db/
COPY apps/sync-gateway/package.json apps/sync-gateway/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps/sync-gateway ./apps/sync-gateway
COPY apps/api ./apps/api

RUN pnpm --filter @pdf-collab/api... build

# ---------- Production Runtime Stage ----------
FROM base AS runner
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared-types/package.json packages/shared-types/
COPY packages/crdt-schema/package.json packages/crdt-schema/
COPY packages/db/package.json packages/db/
COPY apps/sync-gateway/package.json apps/sync-gateway/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

RUN pnpm install --filter @pdf-collab/api... --prod --frozen-lockfile --ignore-scripts

COPY --from=builder /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=builder /app/packages/crdt-schema/dist ./packages/crdt-schema/dist
COPY --from=builder /app/packages/db/dist ./packages/db/dist
COPY --from=builder /app/apps/sync-gateway/dist ./apps/sync-gateway/dist
COPY --from=builder /app/apps/api/dist ./apps/api/dist

RUN mkdir -p /data/blobs && chown -R node:node /app /data
USER node

WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "--import", "@opentelemetry/instrumentation/hook.mjs", "--import", "./dist/tracing.js", "dist/server.js"]
