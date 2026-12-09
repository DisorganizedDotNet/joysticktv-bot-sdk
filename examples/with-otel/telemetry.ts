// Sends the bot's traces and metrics to any OpenTelemetry endpoint, and sets where feature flags come from.
// Import this before the bot is created: a meter made before a provider is set stays silent.
//
// It reads the standard variables, for example:
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318   OTEL_SERVICE_NAME=ping-bot
//   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20…  (for a hosted endpoint)
//
// These packages are the application's to install (the SDK itself needs only the API):
//   bun add @opentelemetry/sdk-trace @opentelemetry/sdk-metrics @opentelemetry/resources \
//     @opentelemetry/context-async-hooks @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http
import { context, metrics, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, detectResources, envDetector } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { InMemoryProvider, OpenFeature } from "@openfeature/server-sdk";

const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
const tracerProvider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
const meterProvider = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: 60_000 })] });

// Bun has no automatic context tracking for OpenTelemetry: this is what lets a span follow the work across `await`.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(tracerProvider);
metrics.setGlobalMeterProvider(meterProvider);

// Flags from memory here; swap in any OpenFeature provider (a file, environment variables, a flag service).
// FLAG_BETA_CHANNELS=abc,def turns `double-points` on for those channels only.
const beta = new Set((Bun.env.FLAG_BETA_CHANNELS ?? "").split(",").filter(Boolean));
await OpenFeature.setProviderAndWait(
  new InMemoryProvider({
    "double-points": { variants: { on: true, off: false }, defaultVariant: "off", disabled: false, contextEvaluator: (ctx) => (beta.has(String(ctx.targetingKey)) ? "on" : "off") },
  }),
);

/** Sends what's still buffered. Call it before the process exits. */
export async function flushTelemetry() {
  await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
}
