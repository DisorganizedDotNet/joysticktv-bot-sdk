/**
 * One JSON object per line, so any log collector can parse every field:
 *
 *   {"level":"info","bot":"songqueue","install":3,"event":"gateway.connected","msg":"connected to Joystick gateway"}
 *   {"level":"error","bot":"songqueue","channel":"abc","event":"handler.failed","where":"onTip","msg":"onTip failed","err":"TypeError: x is undefined","stack":"at …"}
 *
 * Field order: level, bot, the logger's fixed fields, event, the call's fields, msg, error fields, then `trace_id` and
 * `span_id` when the line was written inside a trace.
 *
 * Privacy: log shapes, counts and ids only. Never a username, chat text, tip message, token or control
 * secret, in a field or in `msg`. Error messages are logged, so never put viewer text in a thrown error's message.
 *
 * `info` goes to stdout; `warn` and `error` go to stderr.
 */

import { traceIds } from "./tracing";

/** A field: a primitive, or a small JSON value (e.g. an event's shape), written as nested JSON. */
export type LogValue = string | number | boolean | null | undefined | { [k: string]: unknown } | unknown[];
export type LogFields = Record<string, LogValue>;
export type LogLevel = "info" | "warn" | "error";

export type Logger = {
  info(event: string, msg: string, fields?: LogFields): void;
  warn(event: string, msg: string, fields?: LogFields, err?: unknown): void;
  error(event: string, msg: string, fields?: LogFields, err?: unknown): void;
  /** A logger that adds `fields` (e.g. `{ install: 3 }`) to every line. */
  child(fields: LogFields): Logger;
};

/** Where lines go; tests pass their own. */
export type LogSink = (level: LogLevel, line: string) => void;

const consoleSink: LogSink = (level, line) =>
  level === "error" ? console.error(line) : level === "warn" ? console.warn(line) : console.log(line);

/** Default longest value written for one field; longer ones are cut (a runaway error body must not flood the logs). */
export const MAX_VALUE = 1000;
/** Default stack frames kept per error. */
export const MAX_FRAMES = 12;
/** How much a logger keeps: the bot's tuning (`logMaxValue`, `logMaxFrames`). */
export type LogLimits = { maxValue: number; maxFrames: number };
const DEFAULT_LIMITS: LogLimits = { maxValue: MAX_VALUE, maxFrames: MAX_FRAMES };

/** A field's value as written: long strings are cut; a nested value whose JSON is too long becomes that JSON, cut. */
export function fieldValue(v: LogValue, maxValue = MAX_VALUE): unknown {
  if (typeof v === "string") return v.length > maxValue ? `${v.slice(0, maxValue)}…` : v;
  if (v !== null && typeof v === "object") {
    const json = safeJson(v);
    return json.length > maxValue * 4 ? `${json.slice(0, maxValue * 4)}…` : v;
  }
  return v;
}

const KEY = /^[a-z_][a-z0-9_]*$/;

/** Fields for an error: its name and message, its stack (frames only, one line), and its primitive own properties. */
export function errorFields(err: unknown, maxFrames = MAX_FRAMES): LogFields {
  if (!(err instanceof Error)) return { err: typeof err === "string" ? err : safeJson(err) };
  const out: LogFields = { err: `${err.name}: ${err.message}` };
  for (const [k, v] of Object.entries(err)) {
    const key = `err_${k.toLowerCase()}`;
    if (KEY.test(key) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) out[key] = v;
  }
  const frames = (err.stack ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("at "))
    .slice(0, maxFrames);
  if (frames.length) out.stack = frames.join("\n");
  if (err.cause !== undefined) out.cause = err.cause instanceof Error ? `${err.cause.name}: ${err.cause.message}` : safeJson(err.cause);
  return out;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** Formats one line: a JSON object (always one line: JSON escapes newlines). Empty fields are left out. */
export function formatLine(level: LogLevel, base: LogFields, event: string, msg: string, fields: LogFields = {}, err?: unknown, limits: LogLimits = DEFAULT_LIMITS): string {
  const all: LogFields = { level, ...base, event, ...fields, msg, ...(err === undefined ? {} : errorFields(err, limits.maxFrames)) };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(all)) if (v !== undefined && v !== null) out[k] = fieldValue(v, limits.maxValue);
  return safeJson(out);
}

export function createLogger(bot: string, base: LogFields = {}, sink: LogSink = consoleSink, limits: LogLimits = DEFAULT_LIMITS): Logger {
  const fixed: LogFields = { bot, ...base };
  const write = (level: LogLevel, event: string, msg: string, fields?: LogFields, err?: unknown) => {
    try {
      const ids = traceIds();
      const line = formatLine(level, fixed, event, msg, fields, err, limits);
      const r: unknown = sink(level, ids ? `${line.slice(0, -1)},"trace_id":"${ids.trace_id}","span_id":"${ids.span_id}"}` : line);
      // A sink that returns a promise: one that rejects must not end the process either.
      if (r && typeof (r as PromiseLike<unknown>).then === "function") (r as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      // Logging must never break the bot.
    }
  };
  return {
    info: (event, msg, fields) => write("info", event, msg, fields),
    warn: (event, msg, fields, err) => write("warn", event, msg, fields, err),
    error: (event, msg, fields, err) => write("error", event, msg, fields, err),
    child: (fields) => createLogger(bot, { ...base, ...fields }, sink, limits),
  };
}
