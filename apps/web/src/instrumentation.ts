import { registerOTel } from "@vercel/otel";

/**
 * Railway Native OpenTelemetry Tracing for Next.js 15 Studio Frontend.
 * Automatically picks up Railway's injected OTEL_EXPORTER_OTLP_* and OTEL_SERVICE_NAME
 * environment variables when Tracing is enabled on the `web` service.
 */
export function register() {
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_TRACES_EXPORTER) {
    registerOTel({
      serviceName: process.env.OTEL_SERVICE_NAME ?? "web",
    });
  }
}
