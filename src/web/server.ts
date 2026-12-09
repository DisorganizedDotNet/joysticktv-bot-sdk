// The bot's HTTP surface: health, the install pages, the streamer control API, the bot's own routes and its static
// site, behind one per-visitor rate limit.
import { Elysia, t } from "elysia";
import type { OAuth } from "../joystick/oauth";
import type { BotConfig } from "../runtime/config";
import { WindowLimiter, type Clock } from "../runtime/safety/limits";
import type { SettingsSchema } from "../runtime/settings";
import type { BotDefinition, Runtime } from "../runtime/types";
import type { Install, Store } from "../storage/store";
import type { ErrorHook } from "../telemetry/errors";
import type { Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import { SpanKind, withSpan } from "../telemetry/tracing";
import { CONTROL_HEADER, CONTROL_PATH, controlRoutes } from "./control";
import { oauthRoutes } from "./oauth-routes";
import { staticSite } from "./static";

export type ServerOptions<S extends SettingsSchema> = {
  def: BotDefinition<S, any>;
  rt: Runtime<S>;
  config: BotConfig;
  clock: Clock;
  log: Logger;
  metrics: Metrics;
  onError: ErrorHook;
  store: Store;
  oauth: OAuth;
  /** Every setting the control page shows, and the heading each belongs under. */
  fullSchema: SettingsSchema;
  groups: Record<string, string>;
  /** Identifies this build, so an open overlay can notice the bot was updated. */
  build: string;
  /** How many installs the bot has right now (for /health). */
  installCount(): number;
  /** A streamer just approved the bot. */
  onInstalled(install: Install): void;
  /** Feeds an event to the bot (the test routes, when enabled). */
  handleEvent(ev: any): void;
};

/**
 * What a visitor's address is counted under. An IPv6 visitor usually has a whole /64 to pick addresses from, so those
 * are counted by their /64, or changing address would buy a fresh limit each time.
 */
export function limitKey(address: string): string {
  const a = address.toLowerCase();
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1]!;
  if (!a.includes(":")) return address;
  const [head = "", tail] = a.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function createServer<S extends SettingsSchema>(o: ServerOptions<S>) {
  const { def, rt, config, log } = o;
  const handleEvent = o.handleEvent;
  const apiLimiter = new WindowLimiter(60_000, o.clock);
  // The address the per-visitor rate limit counts. By default that's whoever opened the connection; a bot behind a
  // proxy or CDN says how to find the real visitor (see `clientIp` on the bot definition).
  const visitorOf = def.clientIp ?? ((_headers: Headers, socketAddress: string | undefined) => socketAddress || "?");
  const clientIp = (request: Request, server: { requestIP(r: Request): { address: string } | null } | null) =>
    limitKey(visitorOf(request.headers, server?.requestIP(request)?.address));

  // The first part of a path that is safe to name. Anything else, such as an old control link with its secret in the
  // path, is "other": a request's path never goes into a span or a metric.
  const GROUPS = new Set(["health", "install", "callback", "installed", "api", "control", "overlay", "_astro"]);
  const groupOf = (request: Request) => {
    const first = new URL(request.url).pathname.split("/")[1] ?? "";
    return first === "" ? "home" : GROUPS.has(first) ? first : "other";
  };
  /** Runs one request inside a span, so everything the bot does for it joins that trace, and times it. */
  const traced = (request: Request, handle: () => unknown) => {
    const started = performance.now();
    const group = groupOf(request);
    return withSpan(
      `HTTP ${request.method}`,
      { "http.request.method": request.method, "http.route.group": group },
      async (span) => {
        const res = (await handle()) as Response;
        const status = res?.status ?? 0;
        span.setAttribute("http.response.status_code", status);
        o.metrics.http(request.method, group, status, (performance.now() - started) / 1000);
        return res;
      },
      SpanKind.SERVER,
    );
  };

  const app = new Elysia()
    .wrap((handle: (...args: unknown[]) => unknown, request: Request) => (...args: unknown[]) => traced(request, () => handle(...args)))
    // Unexpected errors get a plain 500: never echo internal messages (file paths, SQL) back to the client.
    .onError({ as: "global" }, ({ code, error, set, request }) => {
      // An unknown control secret answers in JSON, so a control page can tell it apart from a proxy's 404 while the
      // bot restarts (which must not read as "this link is dead").
      if (code === "NOT_FOUND" && (error as Error)?.message === "Unknown control link") {
        set.status = 404;
        return { ok: false, unknownLink: true, message: "Unknown control link" };
      }
      if (code === "NOT_FOUND" || code === "VALIDATION" || code === "PARSE" || code === "INVALID_COOKIE_SIGNATURE") return;
      if (typeof code === "number") return; // an explicit status(...) from a handler
      log.error("http.error", "request failed", { method: request.method }, error);
      o.onError(error, { where: `HTTP ${request.method}` });
      set.status = 500;
      return "Internal error";
    })
    // Control pages call /api/control/~/... and send the secret in a header, so it's never in a logged URL.
    // Swap it in before any control route (built-in or the bot's own) reads `params.secret`.
    .onTransform({ as: "global" }, ({ params, headers }) => {
      const p = params as Record<string, string> | undefined;
      if (p?.secret === CONTROL_PATH) p.secret = headers[CONTROL_HEADER] ?? "";
    })
    .onRequest(({ request, server, set }) => {
      const path = new URL(request.url).pathname;
      // What the control API answers is one streamer's, and the install pages redirect with a channel's secret in the
      // address. Neither may be kept by a cache in front of the bot and replayed to someone else.
      if (path.startsWith("/api/control/") || path === "/callback" || path === "/install") set.headers["cache-control"] = "no-store";
      // Every request is rate limited per IP except built site files (scripts, styles, images), so pages that
      // do work per request (e.g. a public card or year page) can't be hammered either.
      // Only real asset locations are exempt (the site's hashed-asset folder /_astro/ and top-level files like
      // /favicon.svg), never "/y/x.css".
      if (path === "/health" || path.startsWith("/_astro/") || /^\/[^/]+\.(?:js|css|png|jpe?g|gif|svg|webp|ico|woff2?|txt|webmanifest)$/i.test(path)) return;
      if (!apiLimiter.allow(clientIp(request, server), config.apiRequestsPerMinute))
        return new Response("Too many requests", { status: 429, headers: { "retry-after": "60" } });
    })
    // `build` changes with every new build (the git commit, or a per-start id when unknown), so an open overlay can
    // notice the bot was updated and reload itself.
    .get("/health", () => ({ ok: true, bot: def.info.slug, channels: o.installCount(), build: o.build }))
    .use(oauthRoutes({ oauth: o.oauth, store: o.store, log, onInstalled: o.onInstalled }))
    .use(controlRoutes(def, rt, o.fullSchema, o.groups));

  if (def.routes) app.use(def.routes(rt));

  if (config.enableTestRoutes) {
    log.warn("config.test_routes", "test routes enabled: POST /api/test/tip, /api/test/chat");
    app
      .post(
        "/api/test/tip",
        ({ body }) => {
          handleEvent({
            type: "tipped",
            id: crypto.randomUUID(),
            channel_id: body.channel ?? "test-channel",
            data: { who: body.username, how_much: body.amount, tip_menu_item: body.message ?? null },
          });
          return { ok: true };
        },
        { body: t.Object({ username: t.String(), amount: t.Number(), message: t.Optional(t.String()), channel: t.Optional(t.String()) }) },
      )
      .post(
        "/api/test/chat",
        ({ body }) => {
          handleEvent({
            type: "new_message",
            id: crypto.randomUUID(),
            channel_id: body.channel ?? "test-channel",
            data: { author: { username: body.username, badges: body.badges ?? [] }, streamer: { username: "streamer" }, text: body.text },
          });
          return { ok: true };
        },
        {
          body: t.Object({
            username: t.String(),
            text: t.String(),
            badges: t.Optional(t.Array(t.String())),
            channel: t.Optional(t.String()),
          }),
        },
      );
  }

  app.use(staticSite(def.webDist));

  return {
    app,
    /** Client addresses only matter for the current minute's flood limit: call this every minute to forget them. */
    pruneVisitors: () => apiLimiter.prune(),
  };
}
