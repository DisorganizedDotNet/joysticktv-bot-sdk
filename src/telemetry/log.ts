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
 * Levels: `debug` is routine success, one line each (an event received, a tip handled, a message sent); `info` is a
 * rare success that changes state (an install added, a stream gone live, the bot started) or a recovery; `warn` is
 * something off that was handled or will be retried; `error` is a failure. A logger writes its level and above:
 * `LOG_LEVEL` sets the bot's, `info` by default.
 *
 * Names: the SDK's own lines are named `group.thing_word` (see `sdkLog`): the group is a part of the SDK, the thing
 * is optional, and the word is one of `LOG_WORDS`, so `*.failed` finds every failure. A bot's own lines (`rt.log`)
 * may use any name.
 *
 * `debug` and `info` go to stdout; `warn` and `error` go to stderr.
 */

import { traceIds } from "./tracing";

/** A field: a primitive, or a small JSON value (e.g. an event's shape), written as nested JSON. */
export type LogValue = string | number | boolean | null | undefined | { [k: string]: unknown } | unknown[];
export type LogFields = Record<string, LogValue>;
export type LogLevel = "debug" | "info" | "warn" | "error";
export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const rank = (level: LogLevel) => LOG_LEVELS.indexOf(level);
/** `LOG_LEVEL`'s value as a level; anything else is `fallback`. */
export const parseLogLevel = (v: string | undefined, fallback: LogLevel = "info"): LogLevel => {
  const l = v?.trim().toLowerCase();
  return (LOG_LEVELS as readonly string[]).includes(l ?? "") ? (l as LogLevel) : fallback;
};

export type Logger = {
  debug(event: string, msg: string, fields?: LogFields): void;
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

/** A logger for `bot` that writes `level` and above (`info` by default). */
export function createLogger(bot: string, base: LogFields = {}, sink: LogSink = consoleSink, limits: LogLimits = DEFAULT_LIMITS, level: LogLevel = "info"): Logger {
  const fixed: LogFields = { bot, ...base };
  const lowest = rank(level);
  const write = (level: LogLevel, event: string, msg: string, fields?: LogFields, err?: unknown) => {
    if (rank(level) < lowest) return;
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
    debug: (event, msg, fields) => write("debug", event, msg, fields),
    info: (event, msg, fields) => write("info", event, msg, fields),
    warn: (event, msg, fields, err) => write("warn", event, msg, fields, err),
    error: (event, msg, fields, err) => write("error", event, msg, fields, err),
    child: (fields) => createLogger(bot, { ...base, ...fields }, sink, limits, level),
  };
}

/** The parts of the SDK that log: the first half of every SDK log name. */
export const LOG_GROUPS = [
  "bot", "chat", "cleanup", "cloudfront", "config", "db", "event", "gateway", "handler", "install", "link", "live",
  "outbox", "send", "telemetry", "tip", "web",
] as const;
export type LogGroup = (typeof LOG_GROUPS)[number];

/**
 * What happened: the last word of every SDK log name. Each means one thing everywhere:
 *
 * - `refused`: Joystick said no (an action, a token, a whisper).
 * - `held`: the bot chose not to do something, on purpose and safely (a link the asker may not have, a token it won't
 *   present again).
 * - `dropped`: the bot let something go on purpose (a blocked viewer's tip, a reply when too many are waiting).
 * - `lost`: something went missing by accident (a message that waited too long, a tip that couldn't be stored).
 * - `removed`: deleted along with what it belonged to, or by the clean-up.
 * - `retrying`: failed, and will be tried again; `recovered`: was failing, works again (said once); `failed`: failed.
 * - `misconfigured`: a setting or the bot's code needs fixing; `timed_out`: took longer than allowed.
 */
export const LOG_WORDS = [
  "added", "started", "stopping", "stopped", "reported", "connected", "disconnected", "received", "sent", "refreshed",
  "removed", "restored", "changed", "enabled", "handled", "recovered", "refused", "held", "dropped", "lost", "retrying",
  "timed_out", "misconfigured", "failed",
] as const;
export type LogWord = (typeof LOG_WORDS)[number];

/** The second half of an SDK log name: a word, or `thing_word` (`token_refreshed`). */
export type LogName = LogWord | `${string}_${LogWord}`;

/** The SDK's own log for one group: every line is named `group.name`, and a name must end in one of `LOG_WORDS`. */
export type SdkLog = {
  debug(name: LogName, msg: string, fields?: LogFields): void;
  info(name: LogName, msg: string, fields?: LogFields): void;
  warn(name: LogName, msg: string, fields?: LogFields, err?: unknown): void;
  error(name: LogName, msg: string, fields?: LogFields, err?: unknown): void;
};

export function sdkLog(log: Logger, group: LogGroup): SdkLog {
  return {
    // A logger made before `debug` existed (a bot's own, passed in) may not have it: its lines are skipped, not a crash.
    debug: (name, msg, fields) => log.debug?.(`${group}.${name}`, msg, fields),
    info: (name, msg, fields) => log.info(`${group}.${name}`, msg, fields),
    warn: (name, msg, fields, err) => log.warn(`${group}.${name}`, msg, fields, err),
    error: (name, msg, fields, err) => log.error(`${group}.${name}`, msg, fields, err),
  };
}

