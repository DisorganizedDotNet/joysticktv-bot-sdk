// Sends a bot's traces and metrics to an OpenTelemetry endpoint when one is configured, and does nothing otherwise.
// It works with any backend that takes OTLP over HTTP (an OpenTelemetry Collector, Grafana Cloud, Honeycomb, Datadog,
// New Relic…). Everything comes from the standard OpenTelemetry environment variables:
//
//   OTEL_EXPORTER_OTLP_ENDPOINT   where to send, e.g. http://localhost:4318 (or the _TRACES_ / _METRICS_ variants)
//   OTEL_EXPORTER_OTLP_HEADERS    for a hosted backend, e.g. Authorization=Basic%20<credentials>
//   OTEL_SERVICE_NAME             defaults to the bot's slug
//   OTEL_RESOURCE_ATTRIBUTES      extra labels, e.g. deployment.environment=production
//   OTEL_METRIC_EXPORT_INTERVAL   milliseconds between metric exports (default 60000)
//   OTEL_SDK_DISABLED=true        turns it off
//
// Call `startTelemetry` before the bot is created (a meter made before its provider is set stays silent), and pass
// its `flush` as the bot's `onShutdown`. These packages are the bot's to install (the SDK itself needs only the API):
//   @opentelemetry/sdk-trace @opentelemetry/sdk-metrics @opentelemetry/resources @opentelemetry/context-async-hooks
//   @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http
import { context, metrics, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, detectResources, envDetector } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

export type Telemetry = {
  /** Whether traces and metrics are being sent anywhere. */
  on: boolean;
  /** Sends whatever is still buffered and stops. Give it to the bot as `onShutdown`. */
  flush(): Promise<void>;
};

/**
 * Starts sending traces and metrics if an OTLP endpoint is set. `serviceName` names the bot when
 * `OTEL_SERVICE_NAME` doesn't. Says where they go in one log line (the host only: a path or header can hold credentials).
 */
export function startTelemetry(o: { serviceName: string; env?: Record<string, string | undefined> }): Telemetry {
  const env = o.env ?? Bun.env;
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  if (!endpoint || env.OTEL_SDK_DISABLED === "true") return { on: false, flush: async () => {} };
  env.OTEL_SERVICE_NAME ||= o.serviceName;
  const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
  const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL) || 60_000;
  const tracerProvider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
  const meterProvider = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: interval })] });
  // Bun has no automatic context tracking for OpenTelemetry: this lets a span follow the work across `await`.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
  const where = URL.canParse(endpoint) ? new URL(endpoint).host : "the configured endpoint";
  // Written before the bot (and its logger) exists, in the same JSON shape.
  console.log(JSON.stringify({ level: "info", bot: env.OTEL_SERVICE_NAME, event: "telemetry.started", service: env.OTEL_SERVICE_NAME, msg: `traces and metrics go to ${where}` }));
  return {
    on: true,
    flush: async () => {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
    },
  };
}
