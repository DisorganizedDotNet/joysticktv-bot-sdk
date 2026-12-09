import { Elysia, NotFoundError, t } from "elysia";
import { createJoystickApi, JoystickApiError } from "../joystick/http";
import { loadConfig, type BotConfig } from "./config";
import { CONTROL_HEADER, CONTROL_PATH, controlRoutes } from "../web/control";
import { chatSafe } from "./safety/safe-text";
import { openDb } from "../storage/db";
import { createLogger, type Logger, type LogSink } from "../telemetry/log";
import { Gateway } from "../joystick/gateway";
import { createOAuth, REFRESH_EARLY_MS, tokenChannel, tokenScope, type Fetch } from "../joystick/oauth";
import { Outbox, type Outgoing } from "./outbox";
import { joystickClient } from "../joystick/rest";
import { createPipeline, HELP_COOLDOWN } from "./pipeline";
import type { VerbSpec, Verbs } from "./commands";
import { systemClock, WindowLimiter, type Clock } from "./safety/limits";
import { builtInSettings, resolveSettings, type SettingsSchema, type SettingsValues } from "./settings";
import { staticSite } from "../web/static";
import { liveChange, parseStreamEvent, parseUninstall } from "../joystick/events";
import { createStore, type Install } from "../storage/store";
import type { BotDefinition, ChannelCtx, Runtime, Sender } from "./types";

/** Identifies this build for clients: the GIT_COMMIT it was built from when that's set, else a random id per start. */
const BUILD = process.env.GIT_COMMIT && process.env.GIT_COMMIT !== "unknown" ? process.env.GIT_COMMIT : crypto.randomUUID().slice(0, 8);

export type BotOptions = {
  /** Overrides for tests: in-memory db, fake clock, captured messages. */
  config?: Partial<BotConfig>;
  clock?: Clock;
  sender?: Sender;
  /** Replaces `fetch` for Joystick's OAuth and REST calls (tests). */
  fetch?: Fetch;
  /** Where log lines go (tests); defaults to stdout/stderr. */
  logSink?: LogSink;
};

/** How often a running bot writes its `bot.heartbeat` line (gateway state and event counts). */
export const HEARTBEAT_MS = 60_000;
/** How often a running bot asks Joystick whether each channel is live (start and end events update it at once). */
export const LIVE_CHECK_MS = 60_000;

/** Per-verb viewer cooldown settings, so the streamer can tune them on the control page. Mod-only verbs have none. */
function cooldownSettings(def: BotDefinition<any, any>): SettingsSchema {
  const out: SettingsSchema = {};
  const bang = `!${def.info.command.toLowerCase()}`;
  const verbs: [string, VerbSpec][] = [["help", { what: "Lists the commands", cooldown: HELP_COOLDOWN }], ...Object.entries(def.commands.verbs as Record<string, VerbSpec>)];
  for (const [verb, v] of verbs) {
    if (v.who && v.who !== "everyone") continue;
    out[`cooldown:${verb}`] = {
      type: "number",
      label: `${verb === "status" ? bang : `${bang} ${verb}`} cooldown (seconds per viewer)`,
      help: v.what,
      default: v.cooldown ?? 0,
      min: 0,
      max: 600,
    };
  }
  return out;
}

/** Every verb needs a handler, and an overlay needs its link: caught at startup, not when a viewer types it. */
function checkCommands(def: BotDefinition<any, any>) {
  for (const verb of Object.keys(def.commands.verbs)) if (typeof (def.handlers as any)[verb] !== "function") throw new Error(`${def.info.slug}: no handler for verb "${verb}"`);
  for (const verb of Object.keys(def.handlers)) if (!(verb in def.commands.verbs)) throw new Error(`${def.info.slug}: handler for undeclared verb "${verb}"`);
  if (def.commands.overlay !== !!def.overlayUrl) throw new Error(`${def.info.slug}: commands.overlay and overlayUrl must agree`);
  if (!!def.overlayUrl !== !!def.overlaySize) throw new Error(`${def.info.slug}: overlayUrl needs overlaySize (and only then)`);
}

export function createBot<S extends SettingsSchema = {}, V extends Verbs = Verbs>(def: BotDefinition<S, V>, opts: BotOptions = {}) {
  checkCommands(def);
  const config = { ...loadConfig({ dbPath: `${def.info.slug}.sqlite` }), ...opts.config };
  const clock = opts.clock ?? systemClock;
  const log: Logger = createLogger(def.info.slug, {}, opts.logSink);
  const db = openDb(config.dbPath, def.schema ?? {}, def.migrationsFolder);
  const store = createStore(db, clock, tokenChannel);
  const fetchImpl: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const oauth = createOAuth(config, def.scopes, fetchImpl);

  const botSchema = (def.settings ?? {}) as S;
  const cooldowns = cooldownSettings(def);
  const fullSchema: SettingsSchema = { ...builtInSettings, ...cooldowns, ...botSchema };
  const groups: Record<string, string> = {};
  for (const k of Object.keys(builtInSettings)) groups[k] = k === "modsGetControlLink" ? "Control link" : "Spam protection";
  for (const k of Object.keys(cooldowns)) groups[k] = "Command cooldowns";

  // ---------- sending ----------
  // One connection per install, each with its own paced queue of outgoing chat.
  const gateways = new Map<number, Gateway>();
  const outboxes = new Map<Gateway, Outbox>();
  const byChannel = new Map<string, Gateway>();
  /** A queued message as the gateway action that sends it. */
  const asAction = (channelId: string, msg: Outgoing) =>
    msg.kind === "whisper" && msg.to
      ? { action: "send_whisper", username: msg.to, text: msg.text, channel_id: channelId }
      : { action: "send_message", text: msg.text, channel_id: channelId };
  /** Stops a connection and drops what it still had queued. */
  const stopGateway = (gw: Gateway | undefined) => {
    if (!gw) return;
    gw.stop();
    outboxes.get(gw)?.clear();
    outboxes.delete(gw);
  };
  const sender: Sender =
    opts.sender ??
    ((channelId, msg) => {
      const gw = byChannel.get(channelId);
      if (gw) outboxes.get(gw)?.enqueue(channelId, msg);
      // Never log a whisper's text: the control-link whisper carries the channel's secret.
      // Never log the text: it can carry viewer names, viewer text or a control secret.
      else log.warn("send.dropped_no_gateway", "no gateway for channel; dropped a message", { channel: channelId, kind: msg.kind });
    });

  // ---------- REST API ----------
  const refreshing = new Map<number, Promise<string>>();
  /** A channel's access token. A running gateway owns its install's refreshes; without one, refresh here (once at a time). */
  async function channelToken(channelId: string, force: boolean): Promise<string> {
    const gw = byChannel.get(channelId);
    if (gw) return gw.token(force);
    const install = store.installs.byChannel(channelId);
    if (!install) throw new JoystickApiError(0, "channel not installed", "TOKEN", channelId);
    if (!force && install.expiresAt - Date.now() > REFRESH_EARLY_MS) return install.accessToken;
    let p = refreshing.get(install.id);
    if (!p) {
      p = oauth
        .refresh(install.refreshToken)
        .then((t) => {
          store.installs.update(install.id, { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt });
          const scope = t.scope ?? tokenScope(t.accessToken);
          if (scope) store.channels.setScope(channelId, scope);
          return t.accessToken;
        })
        .finally(() => refreshing.delete(install.id));
      refreshing.set(install.id, p);
    }
    return p;
  }

  // ---------- live or not ----------
  // Joystick keeps a channel's chat room open while it's offline, so chat doesn't prove a stream is on: Joystick's own
  // start and end events and its stream status do. Unknown (null) until one of them says.
  const live = new Map<string, boolean>();
  const checkingLive = new Set<string>();
  /** A stream-status answer from Joystick (or a test). */
  function applyLiveStatus(channelId: string, now: boolean) {
    const changed = live.get(channelId) !== now;
    if (changed) log.info("live.status", now ? "live" : "offline", { channel: channelId });
    live.set(channelId, now);
    // Joystick's status says something the bot didn't hear as an event: the first answer after a restart or a
    // new build, or a start or end event missed while the bot was down. The bot catches up (see onLiveStatus).
    if (changed && rt.isInstalled(channelId)) pipeline.liveStatus(channelId, now);
  }
  async function checkLive(channelId: string) {
    if (checkingLive.has(channelId)) return;
    checkingLive.add(channelId);
    try {
      const r = await rt.joystickApi<{ live?: unknown }>(channelId, "GET", "/me/stream");
      if (typeof r?.live === "boolean") applyLiveStatus(channelId, r.live);
      else live.delete(channelId);
    } catch (e) {
      // Unknown, not guessed: bots fall back to their own judgment until Joystick answers again.
      live.delete(channelId);
      log.warn("live.check_failed", "stream status check failed", { channel: channelId, detail: e instanceof Error ? e.message.slice(0, 200) : "error" });
      if (e instanceof JoystickApiError && /not been installed/i.test(e.body)) await confirmUninstalled(channelId);
    } finally {
      checkingLive.delete(channelId);
    }
  }
  // Joystick says "This bot has not been installed" when the streamer removed the bot and the `uninstalled` event was
  // missed (the bot was down). That wording isn't documented, so it only prompts a question: Joystick's token
  // introspection is, and the install is removed only if it says the token is dead.
  const uninstallAsked = new Map<string, number>();
  async function confirmUninstalled(channelId: string) {
    const install = store.installs.byChannel(channelId);
    if (!install || Date.now() - (uninstallAsked.get(channelId) ?? 0) < 10 * 60_000) return;
    uninstallAsked.set(channelId, Date.now());
    try {
      // Both of its tokens must be dead: an access token alone can simply have expired.
      const [access, refresh] = await Promise.all([oauth.introspect(install.accessToken), oauth.introspect(install.refreshToken)]);
      if (access.active || refresh.active) return;
    } catch (e) {
      return log.warn("install.introspect_failed", "couldn't ask Joystick whether the install is still valid", { channel: channelId }, e);
    }
    removeInstalls(channelId, "token no longer valid");
  }

  const checkAllLive = () => {
    for (const channelId of byChannel.keys()) void checkLive(channelId);
  };

  const rt: Runtime<S> = {
    info: def.info,
    config,
    store,
    clock,
    // Reading settings never creates a row, so public endpoints can't be used to fill the db with made-up channels.
    settingsFor: (channelId) =>
      resolveSettings(fullSchema, store.channels.find(channelId)?.values ?? {}) as unknown as SettingsValues<S>,
    channel(channelId): ChannelCtx<S> {
      return {
        channelId,
        settings: rt.settingsFor(channelId),
        say: (text, kind = "tip") => rt.say(channelId, text, kind),
      };
    },
    say(channelId, text, kind = "tip", to, opts) {
      // A paused bot stays quiet in chat; whispers (control links) and the control-link hint still go out.
      if (kind !== "whisper" && !opts?.evenIfPaused && store.channels.find(channelId)?.paused) return;
      sender(channelId, { kind, text: chatSafe(text), to, ...(opts?.important ? { important: true } : {}) });
    },
    joystickApi: createJoystickApi({ fetch: fetchImpl, token: channelToken }),
    joystick: (channelId) => joystickClient(rt.joystickApi, channelId, (data) => byChannel.get(channelId)?.action(data) ?? false),
    async uninstall(channelId) {
      const install = store.installs.byChannel(channelId);
      if (!install) return false;
      try {
        await oauth.revoke(install.refreshToken);
      } catch (e) {
        // The tokens are deleted here either way: without them the bot can't act for the channel again.
        log.warn("install.revoke_failed", "couldn't end the install at Joystick", { channel: channelId }, e);
      }
      removeInstalls(channelId, "uninstalled by the bot");
      return true;
    },
    async whisper(channelId, username, text) {
      // Through the REST API: Joystick refuses public bot messages that link to a domain it hasn't allowed, but delivers whispers.
      if (!store.channels.find(channelId)?.scope?.split(/\s+/).includes("chat:whisper:write")) return false;
      try {
        await rt.joystickApi(channelId, "POST", "/chat/whispers", { username, text: chatSafe(text) });
        return true;
      } catch (e) {
        // Never log the text or the name: the text can hold a link or a secret.
        log.warn("whisper.failed", "whisper failed", { channel: channelId, detail: e instanceof Error ? e.message.slice(0, 200) : "error" });
        return false;
      }
    },
    // The secret rides in the fragment, which browsers never send to a server (so it stays out of access logs).
    controlUrl: (secret) => `${config.publicUrl}/control#k=${encodeURIComponent(secret)}`,
    controlChannel(secret) {
      const row = store.channels.bySecret(secret);
      if (!row) throw new NotFoundError("Unknown control link");
      return row.channelId;
    },
    isInstalled: (channelId) => !!store.installs.byChannel(channelId),
    liveNow: (channelId) => live.get(channelId) ?? null,
    log,
  };

  const pipeline = createPipeline(def, rt, log);
  /**
   * The bot no longer has this channel: stop its connections, delete its tokens (as a privacy policy will promise),
   * then let the bot forget or hide its data.
   */
  function removeInstalls(channelId: string, why: string) {
    const rows = store.installs.all().filter((i) => i.channelId === channelId);
    if (!rows.length) return;
    for (const i of rows) {
      stopGateway(gateways.get(i.id));
      gateways.delete(i.id);
      store.installs.remove(i.id);
    }
    byChannel.delete(channelId);
    live.delete(channelId);
    uninstallAsked.delete(channelId);
    log.info("install.removed", `install removed: ${why}`, { channel: channelId, installs: rows.map((i) => i.id).join(",") });
    uninstalled(channelId);
  }

  /** Every event, from the gateway or a test: a stream start or end updates the channel's live status first. */
  function handleEvent(ev: any) {
    // The streamer removed the bot. Joystick sends this on the connection that is about to stop working.
    const gone = parseUninstall(ev);
    if (gone) return removeInstalls(gone.channelId, "Joystick sent uninstalled");
    const se = parseStreamEvent(ev);
    const change = se ? liveChange(se.type) : undefined;
    if (se && change !== undefined) live.set(se.channelId, change);
    pipeline.handleEvent(ev);
  }

  /** The channel has no install left: kill its control link, then let the bot forget or hide its data. */
  function uninstalled(channelId: string) {
    // A control link from before the uninstall must not keep working (it could write data for a removed channel).
    if (store.channels.find(channelId)) store.channels.resetSecret(channelId);
    try {
      def.onUninstall?.(channelId);
    } catch (e) {
      log.error("handler.failed", "onUninstall failed", { channel: channelId, where: "onUninstall" }, e);
    }
  }

  function startGateway(install: Install) {
    stopGateway(gateways.get(install.id));
    const gw: Gateway = new Gateway({
      install,
      oauth,
      saveTokens: (id, tokens) => void store.installs.update(id, tokens),
      tag: def.info.slug,
      log,
      onConnected: () => outboxes.get(gw)?.resume(),
      onEvent: (ev) => {
        // Joystick sends every channel's events to every one of the bot's connections. Each connection handles only its
        // own channel's, so a message isn't handled once per install, and a channel's replies and whispers always use
        // that channel's own token (never another streamer's).
        if (!ownsEvent(install.channelId, ev)) return;
        if (!install.channelId && ev?.channel_id) byChannel.set(String(ev.channel_id), gw); // token didn't say: learn it
        handleEvent(ev);
      },
      onRevoked: () => {
        // Streamer revoked access: forget their tokens, as the privacy policy promises.
        store.installs.remove(install.id);
        gateways.delete(install.id);
        for (const [ch, g] of byChannel) if (g === gw) byChannel.delete(ch), live.delete(ch);
        log.info("install.revoked", "access revoked; tokens deleted", { install: install.id, channel: install.channelId ?? undefined });
        if (install.channelId && !store.installs.byChannel(install.channelId)) uninstalled(install.channelId);
      },
      onScope: (scope) => install.channelId && store.channels.setScope(install.channelId, scope),
      onError: () => pipeline.countGatewayError(),
    });
    gateways.set(install.id, gw);
    outboxes.set(gw, new Outbox((channelId, msg) => gw.action(asAction(channelId, msg)), config.sendIntervalMs, config.sendQueueMax, log.child({ install: install.id })));
    if (install.channelId) {
      byChannel.set(install.channelId, gw);
      const scope = tokenScope(install.accessToken);
      if (scope) store.channels.setScope(install.channelId, scope);
      if (liveTimer) void checkLive(install.channelId); // a running bot: a new install's status at once
    }
    gw.start();
  }

  // ---------- web ----------
  const apiLimiter = new WindowLimiter(60_000, clock);
  // The address the per-visitor rate limit counts. By default that's whoever opened the connection; a bot behind a
  // proxy or CDN says how to find the real visitor (see `clientIp` on the bot definition).
  const visitorOf = def.clientIp ?? ((_headers: Headers, socketAddress: string | undefined) => socketAddress || "?");
  const clientIp = (request: Request, server: { requestIP(r: Request): { address: string } | null } | null) =>
    visitorOf(request.headers, server?.requestIP(request)?.address);

  const app = new Elysia()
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
      set.status = 500;
      return "Internal error";
    })
    // Control pages call /api/control/~/... and send the secret in a header, so it's never in a logged URL.
    // Swap it in before any control route (built-in or the bot's own) reads `params.secret`.
    .onTransform({ as: "global" }, ({ params, headers }) => {
      const p = params as Record<string, string> | undefined;
      if (p?.secret === CONTROL_PATH) p.secret = headers[CONTROL_HEADER] ?? "";
    })
    .onRequest(({ request, server }) => {
      const path = new URL(request.url).pathname;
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
    .get("/health", () => ({ ok: true, bot: def.info.slug, channels: gateways.size, build: BUILD }))
    .get("/install", ({ redirect }) => redirect(oauth.authorizeUrl(crypto.randomUUID())))
    .get(
      "/callback",
      async ({ query, redirect }) => {
        if (query.error) return redirect(`/installed#error=${encodeURIComponent(query.error)}`);
        if (!query.code) return redirect("/");
        // `state` isn't checked: installs started from Joystick's own install button arrive with an empty or unknown
        // state. That's safe here: a code is only useful with this bot's client secret, and redeeming someone else's code
        // only installs the bot on *their* channel, revealing nothing to whoever sent the link.
        try {
          const tokens = await oauth.exchangeCode(query.code);
          const install = store.installs.save(tokens);
          if (install.channelId) store.channels.setScope(install.channelId, tokens.scope);
          startGateway(install);
          log.info("install.added", "installed", { install: install.id, channel: install.channelId ?? "unknown" });
          if (!install.channelId) return redirect("/installed");
          const row = store.channels.get(install.channelId);
          // The secret travels in the fragment, so it never reaches server logs.
          return redirect(`/installed#c=${encodeURIComponent(install.channelId)}&k=${row.controlSecret}`);
        } catch (e) {
          log.error("install.failed", "install failed", {}, e);
          return redirect("/installed#error=exchange");
        }
      },
      { query: t.Object({ code: t.Optional(t.String()), state: t.Optional(t.String()), error: t.Optional(t.String()) }) },
    )
    .use(controlRoutes(def, rt, fullSchema, groups));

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

  let tick: ReturnType<typeof setInterval> | undefined;
  let prune: ReturnType<typeof setInterval> | undefined;
  let ipPrune: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  let startedAt = Date.now();

  /** One line a minute: gateway state, event counts since the last line, memory. Counts and ids only. */
  function heartbeat() {
    let connected = 0;
    for (const gw of gateways.values()) if (gw.connected) connected++;
    const mem = process.memoryUsage();
    log.info("bot.heartbeat", "heartbeat", {
      installs: gateways.size,
      connected,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      rss_mb: Math.round(mem.rss / 1048576),
      heap_mb: Math.round(mem.heapUsed / 1048576),
      ...pipeline.takeStats(),
    });
  }

  let shuttingDown = false;
  const bot = {
    app,
    db,
    rt,
    handleEvent,
    /** Asks Joystick now whether the channel is live (a running bot does this every minute). */
    checkLive,
    applyLiveStatus,
    /** For tests: sets what Joystick says about the channel being live (null: unknown). */
    setLive(channelId: string, value: boolean | null) {
      if (value === null) live.delete(channelId);
      else live.set(channelId, value);
    },
    /** For tests: writes the heartbeat line now. */
    heartbeat,
    resetCooldowns: pipeline.resetCooldowns,
    /** For tests: the streamer revokes access (tokens deleted, then the bot's onUninstall). */
    revoke(channelId: string) {
      for (const i of store.installs.all()) if (i.channelId === channelId) store.installs.remove(i.id);
      uninstalled(channelId);
    },
    start() {
      if (!config.clientId || !config.clientSecret)
        log.warn("config.missing_credentials", "JOYSTICK_CLIENT_ID / JOYSTICK_CLIENT_SECRET not set");
      store.installs.tidy();
      const all = store.installs.all();
      startedAt = Date.now();
      log.info("bot.start", `starting ${all.length} install(s)`, { build: BUILD, bun: Bun.version, installs: all.length, ids: all.map((i) => i.id).join(",") || "none" });
      for (const i of all) startGateway(i);
      store.pruneSeen();
      prune = setInterval(() => store.pruneSeen(), 3_600_000);
      // Client IPs only matter for the current minute's flood limit: forget them every minute.
      ipPrune = setInterval(() => apiLimiter.prune(), 60_000);
      // One bad tick (a busy db, a bot bug) is logged, not allowed to crash the process and every channel with it.
      const onTick = def.onTick;
      if (onTick)
        tick = setInterval(() => {
          try {
            const r: unknown = onTick();
            if (r instanceof Promise) r.catch((e) => log.error("tick.failed", "tick failed", {}, e));
          } catch (e) {
            log.error("tick.failed", "tick failed", {}, e);
          }
        }, 1000);
      heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
      liveTimer = setInterval(checkAllLive, LIVE_CHECK_MS);
      checkAllLive();
      // Process managers and container runtimes stop a process with SIGTERM and kill it some seconds later. Shutting
      // down at once keeps a restart's gap down to the new process's start-up instead of that wait.
      process.once("SIGTERM", () => void bot.shutdown("SIGTERM"));
      process.once("SIGINT", () => void bot.shutdown("SIGINT"));
      // Log-only: says how the process ended (a crash shows its exit code). It doesn't change how or when it exits.
      process.once("exit", (code) => log.info("bot.exit", "exiting", { code, uptime_s: Math.round((Date.now() - startedAt) / 1000) }));
      app.listen(config.port);
      log.info("bot.listening", `${def.info.emoji} ${def.info.name} on http://localhost:${config.port}`, { port: config.port, public: config.publicUrl });
    },
    stop() {
      clearInterval(tick);
      clearInterval(prune);
      clearInterval(ipPrune);
      clearInterval(heartbeatTimer);
      clearInterval(liveTimer);
      liveTimer = undefined;
      for (const gw of gateways.values()) stopGateway(gw);
      // Only a server that was started (tests never start one) can be stopped.
      if (app.server) void app.stop().catch(() => {});
    },
    /**
     * A clean exit for a restart: chat messages already queued (a level-up, a reply) get up to `drainMs` to go
     * out, then the Joystick connections, the web server and the database close (which also folds SQLite's write-ahead
     * log back into the file), and the process exits.
     */
    async shutdown(signal: string, o: { drainMs?: number; exit?: (code: number) => void } = {}) {
      const { drainMs = 3000, exit = (code: number) => process.exit(code) } = o;
      if (shuttingDown) return;
      shuttingDown = true;
      const waiting = () => [...outboxes.values()].reduce((n, box) => n + box.waiting, 0);
      log.info("bot.stopping", `stopping on ${signal}`, { signal, queued: waiting() });
      const until = Date.now() + drainMs;
      while (waiting() > 0 && Date.now() < until) await Bun.sleep(100);
      try {
        bot.stop();
        db.$client.close();
      } catch (e) {
        log.error("bot.stop_failed", "clean stop failed", {}, e);
      }
      exit(0);
    },
  };
  return bot;
}

export type Bot = ReturnType<typeof createBot>;

/** Whether an event from a connection belongs to that connection's own channel (or the channel isn't known yet). */
export function ownsEvent(installChannel: string | null | undefined, ev: { channel_id?: unknown } | null | undefined): boolean {
  if (!installChannel || ev?.channel_id == null) return true;
  return String(ev.channel_id) === installChannel;
}
