import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { NodeSDK } from "@opentelemetry/sdk-node";

/**
 * Railway Native OpenTelemetry Tracing bootstrap for Core API.
 * Loaded BEFORE app modules via:
 *   node --import @opentelemetry/instrumentation/hook.mjs --import ./dist/tracing.js dist/server.js
 *
 * Reads Railway's auto-injected OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_PROTOCOL,
 * OTEL_EXPORTER_OTLP_HEADERS, OTEL_SERVICE_NAME, and OTEL_SERVICE_VERSION automatically.
 * Never hardcode endpoints or headers here.
 */
const tracingActive = Boolean(
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_TRACES_EXPORTER
);

let sdk: NodeSDK | null = null;

if (tracingActive) {
  sdk = new NodeSDK({
    instrumentations: [
      getNodeAutoInstrumentations({
        // Disable high-volume internal spans to stay well inside Railway's 1,000 spans/10s quota
        "@opentelemetry/instrumentation-fs": { enabled: false },
        "@opentelemetry/instrumentation-dns": { enabled: false },
        "@opentelemetry/instrumentation-net": { enabled: false },
      }),
    ],
  });

  sdk.start();
  console.log(
    `[tracing] OpenTelemetry SDK active (service=${process.env.OTEL_SERVICE_NAME ?? "api"})`
  );

  const shutdownTracing = () => {
    void sdk?.shutdown();
  };
  process.once("SIGTERM", shutdownTracing);
  process.once("SIGINT", shutdownTracing);
}
