import { DiagConsoleLogger, DiagLogLevel, diag } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { NodeSDK } from "@opentelemetry/sdk-node";

/**
 * Railway Native OpenTelemetry Tracing bootstrap for Sync Gateway.
 * Loaded BEFORE app modules via:
 *   node --import @opentelemetry/instrumentation/hook.mjs --import ./dist/tracing.js dist/server.js
 */
const tracingActive = Boolean(
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_TRACES_EXPORTER
);

let sdk: NodeSDK | null = null;

if (tracingActive) {
  diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);

  sdk = new NodeSDK({
    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-fs": { enabled: false },
        "@opentelemetry/instrumentation-dns": { enabled: false },
        "@opentelemetry/instrumentation-net": { enabled: false },
      }),
    ],
  });

  sdk.start();
  console.log(
    `[tracing] OpenTelemetry SDK active (service=${process.env.OTEL_SERVICE_NAME ?? "sync-gateway"}, protocol=${process.env.OTEL_EXPORTER_OTLP_PROTOCOL ?? "default"})`
  );

  const shutdownTracing = () => {
    void sdk?.shutdown();
  };
  process.once("SIGTERM", shutdownTracing);
  process.once("SIGINT", shutdownTracing);
}
