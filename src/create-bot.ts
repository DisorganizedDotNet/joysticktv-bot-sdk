// createBot: puts the pieces together and keeps them going. Each piece lives in its own module under runtime/ (and
// logs under its own name): the Joystick connections (installs), live status (live), every event (events), tips
// (tips), chat and commands (chat), the bot's links (links), what it says (send), its handlers (handlers), the
// hourly clean-up (cleanup); storage, and the web server (web/server). This file starts and stops them.
import { createHash } from "node:crypto";
import { createJoystickApi } from "./joystick/http";
import { createOAuth, tokenChannel, type Fetch } from "./joystick/oauth";
import { joystickClient } from "./joystick/rest";
import type { Commands } from "./runtime/commands";
import { createChat } from "./runtime/chat";
import { createCleanup } from "./runtime/cleanup";
import { checkConfig, listenAddress, loadConfig, reportConfig, type BotConfig } from "./runtime/config";
import { createControl, type ControlCore } from "./runtime/control";
import { checkDefinition, settingsSchema } from "./runtime/definition";
import { createEvents } from "./runtime/events";
import { createHandlers } from "./runtime/handlers";
import { createInstalls } from "./runtime/installs";
import { createLinks, hasWhisper, WHISPER_SCOPE } from "./runtime/links";
import { createLive } from "./runtime/live";
import { resolveMessages } from "./runtime/messages";
import { createSend, restChat, sendLog } from "./runtime/send";
import { Cooldowns, systemClock, type Clock } from "./runtime/safety/limits";
import { chatSafe } from "./runtime/safety/safe-text";
import { resolveSettings, type SettingsSchema, type SettingsValues } from "./runtime/settings";
import { createStats } from "./runtime/stats";
import { createStreams } from "./runtime/streams";
import { createTips } from "./runtime/tips";
import { resolveTuning } from "./runtime/tuning";
import type { BotDefinition, ChannelCtx, Runtime, Sender } from "./runtime/types";
import { openDb } from "./storage/db";
import { createStore } from "./storage/store";
import { safeErrorHook } from "./telemetry/errors";
import { createFlags } from "./telemetry/flags";
import { createLogger, sdkLog, type Logger, type LogSink } from "./telemetry/log";
import { createMetrics } from "./telemetry/metrics";
import { DEFAULT_WEB_CONTROL, type WebControlOptions } from "./web/control";
import { createServer } from "./web/server";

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

export function createBot<S extends SettingsSchema = {}, C extends Commands = Commands>(def: BotDefinition<S, C>, opts: BotOptions = {}) {
  checkDefinition(def);
  const tuning = resolveTuning(def.tuning);
  const messages = resolveMessages(def.messages);
  const web: WebControlOptions | null = def.control?.web ? { ...DEFAULT_WEB_CONTROL, ...(def.control.web === true ? {} : def.control.web) } : null;
  const config = { ...loadConfig({ dbPath: `${def.info.slug}.sqlite` }), ...opts.config };
  checkConfig(config, def.info.slug);
  const clock = opts.clock ?? systemClock;
  const log: Logger = createLogger(def.info.slug, {}, opts.logSink, { maxValue: tuning.logMaxValue, maxFrames: tuning.logMaxFrames }, config.logLevel);
  const say = sdkLog(log, "bot");
  const metrics = createMetrics(def.info.slug);
  const onError = safeErrorHook(def.onError, log, tuning.errorHookReportMs);
  const stats = createStats();
  const handlers = createHandlers({ log, metrics, onError, stats });
  const db = openDb(config.dbPath, def.schema ?? {}, def.migrationsFolder, log);
  const store = createStore(db, clock, tokenChannel, { seenKeepMs: tuning.seenEventsKeepMs, housekeepingMs: tuning.housekeepingMs });
  const streams = createStreams(store, () => clock.now(), tuning);
  const fetchImpl: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const oauth = createOAuth(config, def.scopes, fetchImpl, { oauthTimeoutMs: tuning.oauthTimeoutMs, refreshTimeoutMs: tuning.refreshTimeoutMs });

  const { schema: fullSchema, groups } = settingsSchema(def, messages, tuning, !!web);

  /** The channel has no install left: kill its control link, then let the bot forget or hide its data. */
  function uninstalled(channelId: string) {
    tips.forgetHeld(channelId);
    // A control link from before the uninstall must not keep working (it could write data for a removed channel).
    if (store.channels.find(channelId)) store.channels.resetSecret(channelId);
    // Tips that were still waiting for their handler go with the channel: the handler would run for a channel the
    // bot no longer has, and the rows name viewers.
    store.outgoing.removeChannel(channelId); // chat still waiting to go out to it
    tips.removeStored(channelId);
    // Nothing more will be heard from the channel: its stream (if one was on) ends here, so a reinstall starts afresh.
    // Before presence goes, so onStreamEnd still sees who was watching.
    const ended = streams.end(channelId);
    if (ended.ended) events.streamChange(channelId, ended);
    store.presence.removeChannel(channelId); // who was watching: not kept for a channel the bot left
    const onUninstall = def.onUninstall;
    if (onUninstall) handlers.hook("onUninstall", () => onUninstall(channelId), channelId);
  }

  let running = false;
  // How long the bot was down before this run (see `rt.downtime`): from when the last run was last seen alive to now.
  const lastAlive = store.meta.get("last_alive_at");
  const downtime: { from: number; to: number } | null = lastAlive === undefined ? null : { from: lastAlive, to: clock.now() };
  store.meta.set("last_alive_at", clock.now());
  const sent = sendLog(log);
  const installs = createInstalls({
    store,
    oauth,
    config,
    log,
    metrics,
    tag: def.info.slug,
    tuning,
    onEvent: (ev) => events.handleEvent(ev),
    post: restChat(() => rt.joystickApi, log),
    onClosed: (channelId) => live.forget(channelId),
    onGone: uninstalled,
    // A running bot learns a new install's status at once, without waiting for the next round of checks.
    onStarted: (channelId) => void (running && live.check(channelId)),
    onRefused: () => stats.add("gateway_errors"),
    onSent: sent.sent,
    onUnsent: sent.unsent,
  });

  const live = createLive({
    log,
    ask: (channelId) => rt.joystickApi<{ live?: unknown }>(channelId, "GET", "/me/stream"),
    // The bot catches up (see onLiveStatus), but only for a channel it still has.
    onChange: (channelId, now) => {
      if (!rt.isInstalled(channelId)) return;
      // Streams first, so the bot's onLiveStatus already sees the stream it caught up on.
      events.streamChange(channelId, now ? streams.start(channelId, "status") : streams.end(channelId));
      events.liveStatus(channelId, now);
    },
    onNotInstalled: (channelId) => installs.confirmUninstalled(channelId),
  });

  const send = createSend({ store, db, log, send: installs.send, ...(opts.sender ? { sender: opts.sender } : {}), api: () => rt.joystickApi });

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
      send.sender(channelId, { kind, text: chatSafe(text), to, ...(opts?.important ? { important: true } : {}) });
    },
    joystickApi: createJoystickApi({ fetch: fetchImpl, token: installs.token, timeoutMs: tuning.restTimeoutMs, baseUrl: config.joystickApiUrl, onCall: (c) => metrics.rest(c.method, c.route, c.status, c.seconds) }),
    joystick: (channelId) => joystickClient(rt.joystickApi, channelId, (data) => installs.action(channelId, data)),
    uninstall: (channelId) => installs.uninstall(channelId),
    whisper: (channelId, username, text) => send.whisper(channelId, username, text),
    isInstalled: (channelId) => !!store.installs.byChannel(channelId),
    tipsWaiting: (channelId) => tips.waiting(channelId),
    installedChannels: () => [...new Set(store.installs.all().flatMap((i) => (i.channelId ? [i.channelId] : [])))],
    liveNow: (channelId) => live.now(channelId),
    streams: { current: (channelId) => streams.current(channelId), forActivity: (channelId) => streams.forActivity(channelId) },
    presence: {
      here: (channelId) => {
        // The owner's name is looked up once, not once per viewer.
        const owner = store.channels.find(channelId)?.streamerName?.trim().toLowerCase();
        return store.presence.here(channelId, clock.now(), tuning.presenceStaleMs).filter((p) => p.username.trim().toLowerCase() !== owner);
      },
      of: (channelId, username) => store.presence.of(channelId, username, clock.now(), tuning.presenceStaleMs),
    },
    isStreamer: (channelId, username) => {
      const owner = store.channels.find(channelId)?.streamerName;
      return !!owner && owner.trim().toLowerCase() === username.trim().toLowerCase();
    },
    streamerName: (channelId) => store.channels.find(channelId)?.streamerName ?? null,
    canWhisper: (channelId) => hasWhisper(rt, channelId),
    grantedScopes: (channelId) => store.channels.find(channelId)?.scope?.split(/\s+/).filter(Boolean) ?? null,
    isPaused: (channelId) => !!store.channels.find(channelId)?.paused,
    installEpoch: (channelId) => {
      // Only for an installed channel: reading the secret makes the channel's row, never for a made-up id.
      const install = store.installs.byChannel(channelId);
      if (!install) return null;
      const secret = store.channels.get(channelId).controlSecret;
      return createHash("sha256").update(`install-epoch:${install.id}:${secret}`).digest("hex").slice(0, 12);
    },
    downtime: () => downtime,
    log,
    flags: createFlags(def.info.slug),
    tuning,
    control: {
      run: (channelId, actor, action, args) => control.run(channelId, actor, action, args, handlers.fail(`control ${action}`, channelId)),
      actions: () => control.list(),
      view: (channelId) => control.view(channelId),
      link: (channelId) => (web && rt.isInstalled(channelId) ? accessLink(store.channels.get(channelId).controlSecret) : null),
    },
  };

  /** The control link: the page, with the secret in its fragment (browsers never send that to a server). */
  const accessLink = (secret: string) => `${config.publicUrl}${web!.page}#k=${encodeURIComponent(secret)}`;
  const control: ControlCore = createControl<S>({
    bot: { name: def.info.name, emoji: def.info.emoji, slug: def.info.slug },
    channel: (channelId) => rt.channel(channelId),
    isInstalled: (channelId) => rt.isInstalled(channelId),
    store,
    schema: fullSchema,
    groups,
    whisperScope: WHISPER_SCOPE,
    ...(def.links ? { links: def.links } : {}),
    ...(web ? { accessLink } : {}),
    ...(def.control?.actions ? { actions: def.control.actions } : {}),
    ...(def.control?.who ? { who: def.control.who } : {}),
    onPaused: (channelId, paused) => {
      const onPauseChange = def.onPauseChange;
      if (onPauseChange) handlers.run("onPauseChange", channelId, () => onPauseChange(rt.channel(channelId), paused));
    },
    messages: messages.control,
    settingErrors: messages.settings.errors,
  });

  const cooldowns = new Cooldowns(clock);
  const tips = createTips({ def, rt, log, metrics, onError, handlers, stats, tuning, atomic: send.atomically });
  const links = createLinks({ def, rt, log, messages, tuning, cooldowns, ...(def.control ? { controlLink: rt.control.link } : {}) });
  const chat = createChat({
    def,
    rt,
    log,
    metrics,
    handlers,
    links,
    stats,
    tuning,
    messages,
    cooldowns,
    ...(def.control ? { control: { core: control, ...(def.control.chat ? { chat: def.control.chat } : {}) } } : {}),
  });
  const events = createEvents({
    def,
    rt,
    log,
    metrics,
    onError,
    handlers,
    stats,
    tips,
    handleChat: chat.handleChat,
    presence: {
      enter: (channelId, username) => store.presence.enter(channelId, username, clock.now(), tuning.presenceStaleMs),
      leave: (channelId, username) => store.presence.leave(channelId, username, clock.now(), tuning.presenceStaleMs),
      seen: (channelId, username) => store.presence.seen(channelId, username, clock.now(), tuning.presenceStaleMs),
    },
    uninstalled: (channelId) => {
      tips.forgetHeld(channelId); // before anything that writes: removing the install can fail on a busy database
      installs.remove(channelId, "Joystick sent uninstalled");
    },
    liveChanged: (channelId, now) => {
      live.set(channelId, now);
      return rt.isInstalled(channelId) ? (now ? streams.start(channelId, "event") : streams.end(channelId)) : undefined;
    },
  });
  const handleEvent = events.handleEvent;
  metrics.observe({ installs: () => installs.size, connected: () => installs.connected, queued: () => installs.waiting });

  const { app, pruneVisitors } = createServer({
    def,
    rt,
    config,
    clock,
    log,
    metrics,
    onError,
    store,
    oauth,
    tuning,
    control: web ? { core: control, options: web, unknownLink: messages.control.unknownLink, onFailure: handlers.fail } : null,
    messages: messages.web,
    build: BUILD,
    installCount: () => installs.size,
    onInstalled: (install) => installs.start(install),
    handleEvent,
  });

  const checkAllLive = () => {
    for (const channelId of installs.channels()) void live.check(channelId);
  };

  let tick: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setInterval> | undefined;
  let prune: ReturnType<typeof setInterval> | undefined;
  let ipPrune: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let aliveTimer: ReturnType<typeof setInterval> | undefined;
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  let startedAt = Date.now();

  /** One line a minute: gateway state, event counts since the last line, memory. Counts and ids only. */
  function heartbeat() {
    const mem = process.memoryUsage();
    say.info("reported", "heartbeat", {
      installs: installs.size,
      connected: installs.connected,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      rss_mb: Math.round(mem.rss / 1048576),
      heap_mb: Math.round(mem.heapUsed / 1048576),
      tips_held: tips.parked, // tips the database couldn't take in yet: should be 0
      ...stats.take(),
    });
  }

  let shuttingDown = false;
  let stopping: Promise<void> | undefined;
  const bot = {
    app,
    db,
    rt,
    handleEvent,
    /** Asks Joystick now whether the channel is live (a running bot does this every minute). */
    checkLive: live.check,
    applyLiveStatus: live.apply,
    /** For tests: sets what Joystick says about the channel being live (null: unknown). */
    setLive: live.set,
    /** For tests: writes the heartbeat line now. */
    heartbeat,
    resetCooldowns: () => cooldowns.clear(),
    /** Tries again the tips whose handler failed and whose wait is over (a running bot does this every second). */
    retryPending: () => tips.retryPending(),
    /** For tests: the streamer revokes access (tokens deleted, then the bot's onUninstall). */
    revoke(channelId: string) {
      for (const i of store.installs.all()) if (i.channelId === channelId) store.installs.remove(i.id);
      uninstalled(channelId);
    },
    start() {
      reportConfig(config, log);
      store.installs.tidy();
      const all = store.installs.all();
      startedAt = Date.now();
      say.info("installs_started", `starting ${all.length} install(s)`, { build: BUILD, bun: Bun.version, installs: all.length, ids: all.map((i) => i.id).join(",") || "none" });
      for (const i of all) installs.start(i);
      running = true;
      const housekeeping = createCleanup({ store, tuning, log, unhandledNote: tips.unhandledNote, now: () => clock.now() });
      housekeeping();
      prune = setInterval(housekeeping, tuning.housekeepingMs);
      ipPrune = setInterval(pruneVisitors, tuning.webRateWindowMs);
      // Tips left unfinished (a failed handler, or a restart mid-way) are picked up again when their wait is over.
      retry = setInterval(() => tips.retryPass(), tuning.retryPassMs);
      // One bad tick (a busy db, a bot bug) is logged, not allowed to crash the process and every channel with it.
      const onTick = def.onTick;
      if (onTick) tick = setInterval(() => handlers.hook("onTick", onTick), tuning.tickMs);
      heartbeatTimer = setInterval(heartbeat, tuning.heartbeatMs);
      aliveTimer = setInterval(() => {
        try {
          store.meta.set("last_alive_at", clock.now());
        } catch {
          // A busy database: the next one records it.
        }
      }, tuning.aliveEveryMs);
      liveTimer = setInterval(checkAllLive, tuning.liveCheckMs);
      checkAllLive();
      // Process managers and container runtimes stop a process with SIGTERM and kill it some seconds later. Shutting
      // down at once keeps a restart's gap down to the new process's start-up instead of that wait.
      process.once("SIGTERM", () => void bot.shutdown("SIGTERM"));
      process.once("SIGINT", () => void bot.shutdown("SIGINT"));
      // Log-only: says how the process ended (a crash shows its exit code). It doesn't change how or when it exits.
      process.once("exit", (code) => say.info("stopped", "exiting", { code, uptime_s: Math.round((Date.now() - startedAt) / 1000) }));
      const hostname = listenAddress(config);
      app.listen({ port: config.port, maxRequestBodySize: config.maxRequestBodyBytes, ...(hostname ? { hostname } : {}) });
      const shown = !hostname ? "localhost" : hostname.includes(":") ? `[${hostname}]` : hostname;
      say.info("started", `${def.info.emoji} ${def.info.name} on http://${shown}:${config.port}`, { port: config.port, host: hostname ?? "every interface", public: config.publicUrl });
    },
    stop() {
      clearInterval(tick);
      clearInterval(retry);
      clearInterval(prune);
      clearInterval(ipPrune);
      clearInterval(heartbeatTimer);
      clearInterval(aliveTimer);
      clearInterval(liveTimer);
      liveTimer = undefined;
      running = false;
      tips.close();
      metrics.close();
      installs.stopAll();
      // Only a server that was started (tests never start one) can be stopped.
      if (app.server) void app.stop().catch(() => {});
    },
    /**
     * A clean exit for a restart: chat messages already queued (a level-up, a reply) get up to `drainMs` to go
     * out, then the Joystick connections, the web server and the database close (which also folds SQLite's write-ahead
     * log back into the file), and the process exits.
     */
    shutdown(signal: string, o: { drainMs?: number; exit?: (code: number) => void } = {}): Promise<void> {
      // Called twice (SIGTERM, then SIGINT), it is the one shutdown both callers wait for.
      stopping ??= bot.shutDown(signal, o);
      return stopping;
    },
    /** The steps of `shutdown`. Use `shutdown`. */
    async shutDown(signal: string, o: { drainMs?: number; exit?: (code: number) => void } = {}) {
      const { drainMs = tuning.shutdownDrainMs, exit = (code: number) => process.exit(code) } = o;
      if (shuttingDown) return;
      shuttingDown = true;
      say.info("stopping", `stopping on ${signal}`, { signal, queued: installs.waiting, handlers: handlers.busy });
      const until = Date.now() + drainMs;
      // Handlers still at work finish first (they may queue chat), then what is queued goes out: both within `drainMs`.
      await Promise.race([handlers.idle(), Bun.sleep(drainMs)]);
      while (installs.waiting > 0 && Date.now() < until) await Bun.sleep(100);
      if (handlers.busy > 0 || installs.waiting > 0)
        say.warn("work_lost", "stopping with work unfinished: tips are kept and retried at the next start; other handlers and queued chat are lost", { handlers: handlers.busy, queued: installs.waiting });
      try {
        store.meta.set("last_alive_at", clock.now()); // the next run counts its downtime from here
        bot.stop();
        // A token refresh Joystick is still answering must be stored before the database closes: Joystick has already
        // retired the old token, so losing the new one loses the install. Almost always there is nothing to wait for;
        // when there is, it is worth several seconds. Its request times out by itself.
        const waited = await Promise.race([installs.settled().then(() => true), Bun.sleep(tuning.shutdownRefreshWaitMs).then(() => false)]);
        if (!waited) say.error("token_refresh_lost", "stopping while a token refresh is still unanswered: if Joystick completes it, that install's new tokens are lost");
        if (app.server) await Promise.race([app.stop().catch(() => {}), Bun.sleep(tuning.serverStopWaitMs)]);
        db.$client.close();
      } catch (e) {
        say.error("stop_failed", "clean stop failed", {}, e);
      }
      if (def.onShutdown) {
        try {
          await Promise.race([Promise.resolve().then(() => def.onShutdown!()), Bun.sleep(tuning.shutdownHookMs)]);
        } catch (e) {
          handlers.fail("onShutdown")(e);
        }
      }
      exit(0);
    },
  };
  return bot;
}

export type Bot = ReturnType<typeof createBot>;
