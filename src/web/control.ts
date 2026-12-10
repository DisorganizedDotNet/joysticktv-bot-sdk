// The web transport for control: an HTTP API a page, a script or another service (a Discord bot, say) uses with a
// channel's secret. The secret goes in a header, never the URL, so it can't end up in access logs or caches.
import { Elysia, t } from "elysia";
import type { Actor, ControlCore, ControlResult } from "../runtime/control";
import type { Store } from "../storage/store";

export type WebControlOptions = { path: string; header: string; page: string };
export const DEFAULT_WEB_CONTROL: Readonly<WebControlOptions> = Object.freeze({ path: "/api/control", header: "x-control-secret", page: "/control" });

/** The HTTP status for an action's answer. */
export const statusOf = (r: ControlResult) =>
  r.ok ? 200 : r.code === "not_found" ? 404 : r.code === "not_allowed" ? 403 : r.code === "failed" ? 500 : 400;

/**
 * `GET <path>`: the channel's view. `POST <path>/actions/<id>` with `{ "args": { ... } }`: runs an action. Whoever holds
 * the channel's secret acts as its streamer.
 */
export function webControlRoutes(o: { core: ControlCore; store: Store; options: WebControlOptions; unknownLink: string; onFailure(where: string, channelId: string): (e: unknown) => void }) {
  const { core, store, options } = o;
  const header = options.header.toLowerCase();
  /** The channel the request's secret belongs to, or null (unknown secrets look exactly like a missing channel). */
  const channelOf = (headers: Record<string, string | undefined>) => {
    const secret = headers[header];
    return secret ? (store.channels.bySecret(secret)?.channelId ?? null) : null;
  };
  const actor: Actor = { role: "streamer", via: "web" };
  // One streamer's answers: never kept by a cache in front of the bot and replayed to someone else.
  const NO_STORE = "no-store";
  const notFound = { ok: false as const, message: o.unknownLink, code: "not_found" as const };

  return new Elysia({ prefix: options.path })
    .get("/", async ({ headers, status, set }) => {
      set.headers["cache-control"] = NO_STORE;
      const channelId = channelOf(headers);
      if (!channelId) return status(404, notFound);
      const r = await core.run(channelId, actor, "view", {}, o.onFailure("control view", channelId));
      return r.ok ? r : status(statusOf(r) as 400, r);
    })
    .post(
      "/actions/:action",
      async ({ headers, params, body, status, set }) => {
        set.headers["cache-control"] = NO_STORE;
        const channelId = channelOf(headers);
        if (!channelId) return status(404, notFound);
        const r = await core.run(channelId, actor, params.action, (body?.args ?? {}) as Record<string, unknown>, o.onFailure(`control ${params.action}`, channelId));
        return r.ok ? r : status(statusOf(r) as 400, r);
      },
      { body: t.Optional(t.Object({ args: t.Optional(t.Record(t.String(), t.Unknown())) })) },
    );
}
