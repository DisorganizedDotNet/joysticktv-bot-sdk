// Joystick's REST API (https://api.joystick.tv/api/v1/...), called with a channel install's access token.
import { SpanKind, withSpan } from "../telemetry/tracing";
import { API, type Fetch } from "./oauth";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A REST call Joystick answered with an error status (or that never got an answer: status 0). */
export class JoystickApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly method: string,
    readonly path: string,
  ) {
    super(`Joystick API ${method} ${path} failed: ${status || "no response"}${body ? ` ${body}` : ""}`);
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
  /** Told about every call once it has an answer (status 0: none), for metrics. */
  onCall?(call: { method: string; route: string; status: number; seconds: number }): void;
}): JoystickApi {
  const timeoutMs = o.timeoutMs ?? 10_000;
  return function joystickApi(channelId, method, path, body) {
    // The first part of the path names the endpoint family ("/tip-menus", "/chat"). The rest can hold ids and
    // usernames, so it is kept out of spans and metrics.
    const route = `/${path.replace(/^\/api\/v1/, "").split(/[/?]/)[1] ?? ""}`;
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
    const url = `${API}${path.startsWith("/api/") ? path : `/api/v1${path}`}`;

    const call = async (force: boolean) => {
      const token = await o.token(channelId, force);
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
