import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({
    status: "ok",
    service: process.env.RAILWAY_SERVICE_NAME ?? "web",
    environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.NODE_ENV ?? "development",
    replicaId: process.env.RAILWAY_REPLICA_ID ?? null,
    commitSha: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    tracing: Boolean(
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_TRACES_EXPORTER
    ),
    ts: Date.now(),
  });
}
