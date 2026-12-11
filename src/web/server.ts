// The bot's HTTP surface: health, the install pages, the streamer control API, the bot's own routes and its static
// site, behind one per-visitor rate limit.
import { Elysia, t } from "elysia";
import type { OAuth } from "../joystick/oauth";
import type { BotConfig } from "../runtime/config";
import type { Messages } from "../runtime/messages";
import { WindowLimiter, type Clock } from "../runtime/safety/limits";
import type { SettingsSchema } from "../runtime/settings";
import type { BotDefinition, Runtime } from "../runtime/types";
import type { Install, Store } from "../storage/store";
import type { ErrorHook } from "../telemetry/errors";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import { SpanKind, withSpan } from "../telemetry/tracing";
import type { ControlCore } from "../runtime/control";
import type { Tuning } from "../runtime/tuning";
import { webControlRoutes, type WebControlOptions } from "./control";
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
  tuning: Tuning;
  /** Web control, when the bot has it on. */
  control: { core: ControlCore; options: WebControlOptions; unknownLink: string; onFailure(where: string, channelId: string): (e: unknown) => void } | null;
  /** The plain-text bodies of the server's own error answers (the bot's `messages.web`). */
  messages: Messages["web"];
  /** Identifies this build, so an open overlay can notice the bot was updated. */
  build: string;
  /** How many installs the bot has right now (for /health). */
  installCount(): number;
  /** A streamer just approved the bot. */
  onInstalled(install: Install): void;
  /** Feeds an event to the bot (the test routes, when enabled). */
  handleEvent(ev: any): void;
};

/** An address as written by a proxy or a socket, down to the address itself: no brackets, port or zone. */
function bareAddress(address: unknown): string {
  // Only text is an address. Anything else a `clientIp` might return (nothing, a promise, an object) is "unknown".
  if (typeof address !== "string") return "?";
  let a = address.trim().toLowerCase().slice(0, 64);
  if (!a) return "?";
  const bracketed = a.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) a = bracketed[1]!;
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(":"));
  a = a.replace(/%.*$/, ""); // an interface zone ("fe80::1%eth0")
  // "001.002.003.004" is the same address as "1.2.3.4".
  const v4 = a.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) a = v4.slice(1).map((n) => String(Number(n))).join(".");
  return a || "?";
}

/** The eight groups of an IPv6 address (hex, no leading zeros), or null if it isn't one. */
function ipv6Groups(a: string): string[] | null {
  if (!a.includes(":")) return null;
  let text = a;
  // A trailing dotted quad ("::ffff:1.2.3.4") is two groups.
  const quad = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (quad) text = `${quad[1]}${((Number(quad[2]) << 8) | Number(quad[3])).toString(16)}:${((Number(quad[4]) << 8) | Number(quad[5])).toString(16)}`;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const front = halves[0] ? halves[0].split(":") : [];
  const back = halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2 ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.replace(/^0+(?=.)/, ""));
}

/** The IPv4 address inside an IPv4-mapped IPv6 address (::ffff:a.b.c.d, however it is written), or null. */
function mappedIpv4(groups: string[]): string | null {
  if (!groups.slice(0, 5).every((g) => g === "0") || groups[5] !== "ffff") return null;
  const [hi, lo] = [parseInt(groups[6]!, 16), parseInt(groups[7]!, 16)];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * What a visitor's address is counted under. An IPv6 visitor usually has a whole /64 to pick addresses from, so those
 * are counted by their /64, or changing address would buy a fresh limit each time. An IPv4 address written as IPv6
 * counts as the IPv4 address it is.
 */
export function limitKey(address: unknown): string {
  const a = bareAddress(address);
  const groups = ipv6Groups(a);
  if (!groups) return a;
  return mappedIpv4(groups) ?? `${groups.slice(0, 4).join(":")}::/64`;
}

/** The network a visitor is in (a /24, or a /48 for IPv6): what they are counted under when the table is full. */
export function coarseKey(address: unknown): string {
  const a = bareAddress(address);
  const groups = ipv6Groups(a);
  const v4 = groups ? mappedIpv4(groups) : /^\d+\.\d+\.\d+\.\d+$/.test(a) ? a : null;
  if (v4) return `${v4.split(".").slice(0, 3).join(".")}.0/24`;
  return groups ? `${groups.slice(0, 3).join(":")}::/48` : a;
}

export function createServer<S extends SettingsSchema>(o: ServerOptions<S>) {
  const { def, rt, config, log } = o;
  const logs = { web: sdkLog(log, "web") };
  const handleEvent = o.handleEvent;
  const apiLimiter = new WindowLimiter(o.tuning.webRateWindowMs, o.clock, o.tuning.limiterMaxKeys);
  // The address the per-visitor rate limit counts. By default that's whoever opened the connection; a bot behind a
  // proxy or CDN says how to find the real visitor (see `clientIp` on the bot definition).
  let saidBadAddress = false;
  const visitorOf = def.clientIp ?? ((_headers: Headers, socketAddress: string | undefined) => socketAddress || "?");
  /** The visitor's address as the bot's `clientIp` (or the socket) gives it. Whatever that returns, it can't throw here. */
  const visitor = (request: Request, server: { requestIP(r: Request): { address: string } | null } | null): unknown => {
    try {
      const address: unknown = visitorOf(request.headers, server?.requestIP(request)?.address);
      if (typeof address !== "string" && !saidBadAddress) {
        saidBadAddress = true;
        logs.web.warn("client_ip_misconfigured", "clientIp must return the visitor's address as text (and not a promise): it returned something else, so all visitors share one rate limit", { returned: typeof address });
      }
      return address;
    } catch {
      return "?";
    }
  };

  // The first part of a path that is safe to name: the SDK's own pages, the site's assets, and the bot's `pathGroups`.
  // Anything else is "other": a request's path never goes into a span or a metric.
  const first = (path: string) => path.split("/").filter(Boolean)[0] ?? "";
  const GROUPS = new Set(
    [config.healthPath, config.installPath, config.callbackPath, config.installedPage, "/api", "/_astro", ...(o.control ? [o.control.options.path, o.control.options.page] : []), ...(def.pathGroups ?? [])]
      .map(first)
      .filter(Boolean),
  );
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
      if (code === "NOT_FOUND" || code === "VALIDATION" || code === "PARSE" || code === "INVALID_COOKIE_SIGNATURE") return;
      if (typeof code === "number") return; // an explicit status(...) from a handler
      logs.web.error("request_failed", "request failed", { method: request.method }, error);
      o.onError(error, { where: `HTTP ${request.method}` });
      set.status = 500;
      return o.messages.internalError;
    })
    .onRequest(({ request, server, set }) => {
      const path = new URL(request.url).pathname;
      // Browsers take every answer as the type it says it is, never a guess from its content.
      set.headers["x-content-type-options"] = "nosniff";
      // The install pages redirect with a channel's secret in the address: never kept by a cache in front of the bot and
      // replayed to someone else. (The control API says so itself.)
      if (path === config.callbackPath || path === config.installPath) set.headers["cache-control"] = "no-store";
      // The pages that show a channel's control link (the installed page, the control page) are never cached, never
      // send a referrer, and are never shown inside another site's frame, where a click could be borrowed.
      if (path === config.installedPage || path === o.control?.options.page) {
        set.headers["cache-control"] = "no-store";
        set.headers["referrer-policy"] = "no-referrer";
        set.headers["x-frame-options"] = "DENY";
        set.headers["content-security-policy"] = "frame-ancestors 'none'";
      }
      // Every request is rate limited per IP except built site files (scripts, styles, images), so pages that
      // do work per request (e.g. a public card or year page) can't be hammered either.
      // Only real asset locations are exempt (the site's hashed-asset folder /_astro/ and top-level files like
      // /favicon.svg), never "/y/x.css".
      if (path === config.healthPath || path.startsWith("/_astro/") || /^\/[^/]+\.(?:js|css|png|jpe?g|gif|svg|webp|ico|woff2?|txt|webmanifest)$/i.test(path)) return;
      const who = visitor(request, server);
      let key = "?";
      let wider = "?";
      try {
        key = limitKey(who);
        wider = coarseKey(who);
      } catch {
        // An address that can't be read counts as unknown; it never fails the request.
      }
      if (!apiLimiter.allow(key, config.apiRequestsPerMinute, wider))
        return new Response(o.messages.tooManyRequests, { status: 429, headers: { "retry-after": "60" } });
    })
    // `build` changes with every new build (the git commit, or a per-start id when unknown), so an open overlay can
    // notice the bot was updated and reload itself.
    .get(config.healthPath, () => ({ ok: true, bot: def.info.slug, channels: o.installCount(), build: o.build }))
    .use(oauthRoutes({ oauth: o.oauth, store: o.store, log, onInstalled: o.onInstalled, paths: config, giveSecret: !!o.control }));
  if (o.control) app.use(webControlRoutes({ core: o.control.core, store: o.store, options: o.control.options, unknownLink: o.control.unknownLink, onFailure: o.control.onFailure }));

  if (def.routes) app.use(def.routes(rt));

  if (config.enableTestRoutes) {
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

  app.use(staticSite(def.webDist, o.control?.options.page ?? null, o.messages.notFound));

  return {
    app,
    /** Client addresses only matter for the current minute's flood limit: call this every minute to forget them. */
    pruneVisitors: () => apiLimiter.prune(),
  };
}
