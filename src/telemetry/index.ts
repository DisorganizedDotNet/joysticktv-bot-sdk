// Logs, traces, metrics, the error hook and feature flags. Traces and metrics go through the OpenTelemetry API and
// flags through OpenFeature: the application chooses where they go by installing an SDK, exporter or provider.
export { createLogger, type LogFields, type Logger, type LogLevel, type LogSink, type LogValue } from "./log";
export { INSTRUMENTATION, recordError, traceIds, withSpan } from "./tracing";
export { createMetrics, type CommandOutcome, type Metrics } from "./metrics";
export { type ErrorContext, type ErrorHook } from "./errors";
export { createFlags, type FlagOptions, type Flags } from "./flags";
