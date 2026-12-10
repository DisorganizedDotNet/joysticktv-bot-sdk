// Joystick's REST API (https://api.joystick.tv/api/v1/...), called with a channel install's access token.
import { SpanKind, withSpan } from "../telemetry/tracing";
import { API, type Fetch } from "./oauth";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * The first part of a REST path: the endpoint family ("/tip-menus", "/chat"). The rest of a path can hold ids and
 * usernames, so only this goes into messages, logs, spans and metrics.
 */
export const routeOf = (path: string) => `/${path.replace(/^\/api\/v1/, "").split(/[/?]/)[1] ?? ""}`;

/** What Joystick said was wrong, as the names of its error fields only (their values can quote usernames). */
function reasonOf(body: string): string {
  try {
    const j = JSON.parse(body);
    if (j && typeof j.errors === "object" && j.errors) {
      // Only names that look like field names: Joystick's answer is not ours to repeat word for word.
      const names = Object.keys(j.errors).filter((k) => /^[a-z_]{1,40}$/i.test(k)).slice(0, 5);
      return names.length ? ` (${names.join(", ")})` : "";
    }
    if (typeof j?.error === "string" && /^[a-z_]{1,40}$/.test(j.error)) return ` (${j.error})`;
  } catch {}
  return "";
}

/**
 * A REST call Joystick answered with an error status (or that never got an answer: status 0).
 *
 * `path` and `body` are there for code to read, but they are kept out of the message and are not enumerable, so they
 * never reach a log line, a span or an error tracker by accident: a path can hold a username, and Joystick's answer
 * can quote one.
 */
export class JoystickApiError extends Error {
  declare readonly path: string;
  declare readonly body: string;
  /** The endpoint family, e.g. "/chat" (empty for a failure before any request was made). */
  readonly route: string;
  constructor(
    readonly status: number,
    body: string,
    readonly method: string,
    path: string,
  ) {
    const route = method === "TOKEN" ? "" : routeOf(path);
    // With no response, `body` is this client's own description of what went wrong (a timeout, no install).
    super(`Joystick API ${method}${route ? ` ${route}` : ""} failed: ${status ? `${status}${reasonOf(body)}` : body || "no response"}`);
    this.route = route;
    Object.defineProperty(this, "path", { value: path, enumerable: false });
    Object.defineProperty(this, "body", { value: body, enumerable: false });
  }
}

/**
 * Calls the REST API for one channel. `path` is under /api/v1 (e.g. "/tip-menus"), or starts with "/api/".
 * Resolves with the parsed JSON (null for an empty body); rejects with a JoystickApiError.
 */
export type JoystickApi = <T = any>(channelId: string, method: HttpMethod, path: string, body?: unknown) => Promise<T>;

export function createJoystickApi(o: {
  fetch: Fetch;
  /** The channel's current access token; `force` asks for a refreshed one (after a 401). */
  token(channelId: string, force: boolean): Promise<string>;
  timeoutMs?: number;
  /** Joystick's address (the bot's config). */
  baseUrl?: string;
  /** Told about every call once it has an answer (status 0: none), for metrics. */
  onCall?(call: { method: string; route: string; status: number; seconds: number }): void;
}): JoystickApi {
  const timeoutMs = o.timeoutMs ?? 10_000;
  return function joystickApi(channelId, method, path, body) {
    // The first part of the path names the endpoint family ("/tip-menus", "/chat"). The rest can hold ids and
    // usernames, so it is kept out of spans and metrics.
    const route = routeOf(path);
    const started = performance.now();
    const done = (status: number) => o.onCall?.({ method, route, status, seconds: (performance.now() - started) / 1000 });
    return withSpan(
      "joystick.rest",
      { "http.request.method": method, "joystick.rest.route": route, "joystick.channel.id": channelId },
      async (span) => {
        try {
          const result = await request(channelId, method, path, body, (status) => span.setAttribute("http.response.status_code", status));
          done(result.status);
          return result.value;
        } catch (e) {
          done(e instanceof JoystickApiError ? e.status : 0);
          throw e;
        }
      },
      SpanKind.CLIENT,
    );
  };

  async function request(channelId: string, method: HttpMethod, path: string, body: unknown, onStatus: (status: number) => void): Promise<{ status: number; value: any }> {
    // The token only ever goes to Joystick: a full URL is refused rather than followed.
    if (!path.startsWith("/") || path.startsWith("//")) throw new JoystickApiError(0, "path must start with /", method, path);
    const url = `${o.baseUrl ?? API}${path.startsWith("/api/") ? path : `/api/v1${path}`}`;

    const call = async (force: boolean) => {
      let token: string;
      try {
        token = await o.token(channelId, force);
      } catch (e) {
        if (e instanceof JoystickApiError) throw e;
        // No usable token (it couldn't be refreshed, or the install is gone). Reported like any failed call; the
        // token error itself is kept as the cause.
        throw Object.assign(new JoystickApiError(force ? 401 : 0, "no usable access token for the channel", method, path), { cause: e });
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      try {
        return await o.fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw new JoystickApiError(0, e instanceof Error ? e.message : String(e), method, path);
      }
    };

    let res = await call(false);
    if (res.status === 401) res = await call(true); // token may have just expired: refresh once and retry
    onStatus(res.status);
    const text = await res.text();
    if (!res.ok) throw new JoystickApiError(res.status, text.slice(0, 300), method, path);
    if (!text.trim()) return { status: res.status, value: null };
    try {
      return { status: res.status, value: JSON.parse(text) };
    } catch {
      return { status: res.status, value: text };
    }
  }
}
