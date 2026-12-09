// Joystick's REST API (https://api.joystick.tv/api/v1/...), called with a channel install's access token.
import type { Fetch } from "./joystick";

const API = "https://api.joystick.tv";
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
}): JoystickApi {
  const timeoutMs = o.timeoutMs ?? 10_000;
  return async function joystickApi(channelId, method, path, body) {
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
    const text = await res.text();
    if (!res.ok) throw new JoystickApiError(res.status, text.slice(0, 300), method, path);
    if (!text.trim()) return null as any;
    try {
      return JSON.parse(text);
    } catch {
      return text as any;
    }
  };
}
