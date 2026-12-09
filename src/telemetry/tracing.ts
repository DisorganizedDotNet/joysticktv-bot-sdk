// Traces, through the OpenTelemetry API. The SDK only describes what happened: it creates spans, and they go nowhere
// unless the application installs an OpenTelemetry SDK and an exporter.
//
// Privacy: the same rule as the logs. A span's name, attributes and events carry ids, types and counts, never a
// username, chat or tip text, token or control secret. A thrown error's message is recorded, so never put viewer text
// in one.
import { SpanKind, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";

/** The name spans and metrics are published under. */
export const INSTRUMENTATION = "joysticktv-bot-sdk";

/** Marks a span failed and attaches the error. */
export function recordError(span: Span, err: unknown) {
  span.setStatus({ code: SpanStatusCode.ERROR });
  if (err instanceof Error) span.recordException(err);
  else span.recordException(String(err));
}

/**
 * Runs `fn` inside a span, as the active span for everything it calls. Works for a function that returns a promise:
 * the span ends when the promise settles. An error is recorded on the span and thrown on.
 */
export function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => T, kind: SpanKind = SpanKind.INTERNAL): T {
  return trace.getTracer(INSTRUMENTATION).startActiveSpan(name, { attributes, kind }, (span) => {
    try {
      const result = fn(span);
      if (result instanceof Promise) {
        return result.then(
          (value) => (span.end(), value),
          (err) => {
            recordError(span, err);
            span.end();
            throw err;
          },
        ) as T;
      }
      span.end();
      return result;
    } catch (err) {
      recordError(span, err);
      span.end();
      throw err;
    }
  });
}

/** The ids of the span in progress, for a log line to carry, so a line can be found from its trace and back. */
export function traceIds(): { trace_id: string; span_id: string } | undefined {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !trace.isSpanContextValid(ctx)) return undefined;
  return { trace_id: ctx.traceId, span_id: ctx.spanId };
}

export { SpanKind };
