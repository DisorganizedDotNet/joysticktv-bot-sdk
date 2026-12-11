// createBot: puts the pieces together. The Joystick connections (runtime/installs), live status (runtime/live), the
// event pipeline (runtime/pipeline), storage and the web server (web/server), and the timers that keep them going.
import { statSync } from "node:fs";
import { liveChange, parseStreamEvent, parseUninstall } from "./joystick/events";
import { createJoystickApi } from "./joystick/http";
import { createOAuth, tokenChannel, type Fetch } from "./joystick/oauth";
import { joystickClient } from "./joystick/rest";
import type { Commands } from "./runtime/commands";
import { createControl, type ControlCore } from "./runtime/control";
import { resolveMessages, type Messages } from "./runtime/messages";
import { resolveTuning, type Tuning } from "./runtime/tuning";
import { loadConfig, type BotConfig } from "./runtime/config";
import { createInstalls } from "./runtime/installs";
import { createLive } from "./runtime/live";
import { createStreams } from "./runtime/streams";
import { createPipeline, WHISPER_SCOPE } from "./runtime/pipeline";
import { systemClock, type Clock } from "./runtime/safety/limits";
import { chatSafe } from "./runtime/safety/safe-text";
import { builtInSettings, hexColor, resolveSettings, type SettingsSchema, type SettingsValues } from "./runtime/settings";
import type { BotDefinition, ChannelCtx, Runtime, Sender } from "./runtime/types";
import { openDb } from "./storage/db";
import { createStore } from "./storage/store";
import { safeErrorHook } from "./telemetry/errors";
import { createFlags } from "./telemetry/flags";
import { createLogger, sdkLogs, type Logger, type LogSink } from "./telemetry/log";
import { createMetrics } from "./telemetry/metrics";
import { withSpan } from "./telemetry/tracing";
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

/** A cooldown setting for each command anyone (or any subscriber) can use, so the streamer can tune it. */
function cooldownSettings(def: BotDefinition<any, any>, m: Messages, t: Tuning): SettingsSchema {
  const out: SettingsSchema = {};
  for (const [id, c] of Object.entries(def.commands.commands as Commands)) {
    if (c.who === "mods" || c.who === "streamer") continue;
    out[`cooldown:${id}`] = { type: "number", label: m.settings.cooldownLabel({ trigger: c.trigger.trim() }), help: c.what, default: c.cooldown ?? 0, min: 0, max: t.cooldownMaxSeconds };
  }
  return out;
}

/** Every command needs a handler and every handler a command: caught at startup, not when a viewer types it. */
function checkCommands(def: BotDefinition<any, any>) {
  const ids = Object.keys(def.commands.commands);
  for (const id of ids) if (typeof (def.handlers as any)[id] !== "function") throw new Error(`${def.info.slug}: no handler for command "${id}"`);
  for (const id of Object.keys(def.handlers)) if (!ids.includes(id)) throw new Error(`${def.info.slug}: handler for undeclared command "${id}"`);
  if (!!def.overlayUrl !== !!def.overlaySize) throw new Error(`${def.info.slug}: overlayUrl needs overlaySize (and only then)`);
}

/** A colour setting's default must already be "#rrggbb" in lower case: caught at startup, not on the control page. */
function checkSettings(def: BotDefinition<any, any>) {
  for (const [key, d] of Object.entries((def.settings ?? {}) as SettingsSchema))
    if (d.type === "color" && (typeof d.default !== "string" || hexColor(d.default) !== d.default)) throw new Error(`${def.info.slug}: setting "${key}" needs a default like "#ff3d8b"`);
}

/** Whether a URL's host is this machine or a name reserved for testing (`.localhost`, `.test`). */
function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1" || host.endsWith(".localhost") || host.endsWith(".test");
  } catch {
    return false;
  }
}

export function createBot<S extends SettingsSchema = {}, C extends Commands = Commands>(def: BotDefinition<S, C>, opts: BotOptions = {}) {
  checkCommands(def);
  checkSettings(def);
  const tuning = resolveTuning(def.tuning);
  const messages = resolveMessages(def.messages);
  const web: WebControlOptions | null = def.control?.web ? { ...DEFAULT_WEB_CONTROL, ...(def.control.web === true ? {} : def.control.web) } : null;
  const config = { ...loadConfig({ dbPath: `${def.info.slug}.sqlite` }), ...opts.config };
  // The test routes let anyone who can reach the bot send it chat and tips as anybody, the streamer included. On a
  // public address that hands out every channel's control link, so they are refused there.
  if (config.enableTestRoutes && !isLocalUrl(config.publicUrl))
    throw new Error(`${def.info.slug}: ENABLE_TEST_ROUTES is on but PUBLIC_URL (${config.publicUrl}) is not a local address. The test routes let anyone act as any streamer: turn them off, or use localhost or a .test name.`);
  // And they are only ever served to this machine, whatever address is asked for.
  if (config.enableTestRoutes && config.host && !["127.0.0.1", "::1", "[::1]", "localhost"].includes(config.host))
    throw new Error(`${def.info.slug}: ENABLE_TEST_ROUTES is on but HOST (${config.host}) is not this machine only. Use 127.0.0.1, or turn the test routes off.`);
  const clock = opts.clock ?? systemClock;
  const log: Logger = createLogger(def.info.slug, {}, opts.logSink, { maxValue: tuning.logMaxValue, maxFrames: tuning.logMaxFrames }, config.logLevel);
  const logs = sdkLogs(log);
  const metrics = createMetrics(def.info.slug);
  const onError = safeErrorHook(def.onError, log, tuning.errorHookReportMs);
  const db = openDb(config.dbPath, def.schema ?? {}, def.migrationsFolder);
  const store = createStore(db, clock, tokenChannel, { seenKeepMs: tuning.seenEventsKeepMs, housekeepingMs: tuning.housekeepingMs });
  const streams = createStreams(store, () => clock.now(), tuning);
  // A new database is created for the bot's user alone; one that was already there keeps the permissions it has. If
  // those let others read it, say so: it holds every streamer's tokens.
  if (config.dbPath !== ":memory:" && config.dbPath !== "" && !config.dbPath.startsWith("file:")) {
    try {
      const mode = statSync(config.dbPath).mode & 0o777;
      if (mode & 0o007) logs.db.warn("permissions_misconfigured", "the database file can be read by other users on this machine; it holds every streamer's tokens (chmod 600 it unless that is intended)", { mode: mode.toString(8) });
    } catch {}
  }
  const fetchImpl: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const oauth = createOAuth(config, def.scopes, fetchImpl, { oauthTimeoutMs: tuning.oauthTimeoutMs, refreshTimeoutMs: tuning.refreshTimeoutMs });

  const botSchema = (def.settings ?? {}) as S;
  const cooldowns = cooldownSettings(def, messages, tuning);
  const sdkSettings = builtInSettings(messages.settings, tuning, !!web);
  const fullSchema: SettingsSchema = { ...sdkSettings, ...cooldowns, ...botSchema };
  const groups: Record<string, string> = {};
  for (const k of Object.keys(sdkSettings)) groups[k] = k === "modsGetControlLink" ? messages.settings.groupControlLink : messages.settings.groupProtection;
  for (const k of Object.keys(cooldowns)) groups[k] = messages.settings.groupCooldowns;

  /** Tips for the channel that are still held in memory are never handled. Touches no database, so it can't fail. */
  function dropHeldTips(channelId: string) {
    const held = pipeline.forgetChannel(channelId);
    if (held) logs.tip.warn("removed", "tips still waiting to be stored were dropped with the channel", { channel: channelId, count: held });
  }

  /** The channel has no install left: kill its control link, then let the bot forget or hide its data. */
  function uninstalled(channelId: string) {
    dropHeldTips(channelId);
    // A control link from before the uninstall must not keep working (it could write data for a removed channel).
    if (store.channels.find(channelId)) store.channels.resetSecret(channelId);
    // Tips that were still waiting for their handler go with the channel: the handler would run for a channel the
    // bot no longer has, and the rows name viewers.
    store.outgoing.removeChannel(channelId); // chat still waiting to go out to it
    const dropped = store.pending.removeChannel(channelId);
    if (dropped) logs.tip.warn("removed", "unhandled tips were removed with the channel", { channel: channelId, count: dropped });
    // Nothing more will be heard from the channel: its stream (if one was on) ends here, so a reinstall starts afresh.
    const ended = streams.end(channelId);
    if (ended.ended) pipeline.streamChange(channelId, ended);
    try {
      def.onUninstall?.(channelId);
    } catch (e) {
      logs.handler.error("failed", "onUninstall failed", { channel: channelId, where: "onUninstall" }, e);
      onError(e, { where: "onUninstall", channelId });
    }
  }

  let running = false;
  const installs = createInstalls({
    store,
    oauth,
    config,
    log,
    metrics,
    tag: def.info.slug,
    tuning,
    onEvent: (ev) => handleEvent(ev),
    onClosed: (channelId) => live.forget(channelId),
    onGone: uninstalled,
    // A running bot learns a new install's status at once, without waiting for the next round of checks.
    onStarted: (channelId) => void (running && live.check(channelId)),
    onRefused: () => pipeline.countGatewayError(),
  });

  const live = createLive({
    log,
    ask: (channelId) => rt.joystickApi<{ live?: unknown }>(channelId, "GET", "/me/stream"),
    // The bot catches up (see onLiveStatus), but only for a channel it still has.
    onChange: (channelId, now) => {
      if (!rt.isInstalled(channelId)) return;
      // Streams first, so the bot's onLiveStatus already sees the stream it caught up on.
      pipeline.streamChange(channelId, now ? streams.start(channelId, "status") : streams.end(channelId));
      pipeline.liveStatus(channelId, now);
    },
    onNotInstalled: (channelId) => installs.confirmUninstalled(channelId),
  });

  /** Hands a message to the channel's queue. `recorded`: it is already in the database (see below). */
  const queue = (channelId: string, msg: Parameters<Sender>[1], recorded?: { row?: number; at: number }) => {
    if (installs.send(channelId, msg, recorded)) return;
    // Never log the text: it can carry viewer names, viewer text or a control secret.
    logs.send.warn("message_dropped", "no gateway for channel; dropped a message", { channel: channelId, kind: msg.kind });
    if (recorded?.row !== undefined) {
      try {
        store.outgoing.take(recorded.row, channelId, msg, recorded.at);
      } catch {}
    }
  };
  const deliver: Sender = opts.sender ?? ((channelId, msg) => queue(channelId, msg));
  // Chat queued while `atomically` runs is held back until the database work has committed, and dropped if it didn't.
  // One list per nested call: an inner one that succeeds hands its messages to the outer, which may still fail.
  //
  // Each such message is written to the database inside that same transaction. So "the tip was counted" and "its
  // thank-you is waiting to go out" are saved together or not at all: a bot that stops right after the commit still
  // says it after the restart, and one that rolls back says nothing.
  const held: (() => void)[][] = [];
  const sender: Sender = (channelId, msg) => {
    const current = held.at(-1);
    if (!current) return deliver(channelId, msg);
    if (opts.sender) return void current.push(() => deliver(channelId, msg));
    const at = Date.now();
    let row: number | undefined;
    try {
      row = store.outgoing.add(channelId, msg, at);
    } catch (e) {
      // Not recorded: it is still said after the commit, but only from memory.
      logs.outbox.warn("journal_failed", "outgoing chat couldn't be recorded: it waits in memory only", { channel: channelId }, e);
    }
    current.push(() => queue(channelId, msg, { row, at }));
  };
  /**
   * Runs `fn` in one database transaction, holding back the chat it queues. If it throws, nothing it wrote is kept and
   * nothing it said goes out, so it can be run again.
   *
   * The transaction takes the database's write lock at the start (BEGIN IMMEDIATE), so nothing else can write between
   * what `fn` reads and what it writes; a write through any other connection to the same file fails while it runs.
   * Called inside itself, and for a handler's own `db.transaction`, it nests as a savepoint.
   */
  function atomically(fn: () => void) {
    const mine: (() => void)[] = [];
    const outer = held.at(-1);
    held.push(mine);
    try {
      const tx = db.$client.transaction(fn);
      if (outer) tx();
      else tx.immediate();
    } finally {
      held.pop();
    }
    if (outer) return void outer.push(...mine);
    for (const send of mine) {
      try {
        send();
      } catch (e) {
        // The database work is committed: a message that couldn't be queued must not undo it or stop the others.
        logs.send.error("queue_failed", "a chat message couldn't be queued", {}, e);
      }
    }
  }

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
    joystickApi: createJoystickApi({ fetch: fetchImpl, token: installs.token, timeoutMs: tuning.restTimeoutMs, baseUrl: config.joystickApiUrl, onCall: (c) => metrics.rest(c.method, c.route, c.status, c.seconds) }),
    joystick: (channelId) => joystickClient(rt.joystickApi, channelId, (data) => installs.action(channelId, data)),
    uninstall: (channelId) => installs.uninstall(channelId),
    async whisper(channelId, username, text) {
      // Through the REST API: Joystick refuses public bot messages that link to a domain it hasn't allowed, but delivers whispers.
      if (!store.channels.find(channelId)?.scope?.split(/\s+/).includes(WHISPER_SCOPE)) return false;
      try {
        const answer = await rt.joystickApi<{ sent?: unknown } | null>(channelId, "POST", "/chat/whispers", { username, text: chatSafe(text) });
        // Joystick can accept the request and still not deliver the whisper. That is not "sent".
        if (answer?.sent === false) {
          logs.send.warn("whisper_failed", "Joystick did not send the whisper", { channel: channelId, detail: "sent: false" });
          return false;
        }
        return true;
      } catch (e) {
        // Never log the text or the name: the text can hold a link or a secret.
        logs.send.warn("whisper_failed", "whisper failed", { channel: channelId, detail: e instanceof Error ? e.message.slice(0, 200) : "error" });
        return false;
      }
    },
    isInstalled: (channelId) => !!store.installs.byChannel(channelId),
    liveNow: (channelId) => live.now(channelId),
    streams: { current: (channelId) => streams.current(channelId) },
    isStreamer: (channelId, username) => {
      const owner = store.channels.find(channelId)?.streamerName;
      return !!owner && owner.trim().toLowerCase() === username.trim().toLowerCase();
    },
    log,
    flags: createFlags(def.info.slug),
    tuning,
    control: {
      run: (channelId, actor, action, args) => control.run(channelId, actor, action, args, (e) => onFailure(`control ${action}`, channelId)(e)),
      actions: () => control.list(),
      view: (channelId) => control.view(channelId),
      link: (channelId) => (web && rt.isInstalled(channelId) ? accessLink(store.channels.get(channelId).controlSecret) : null),
    },
  };

  /** The control link: the page, with the secret in its fragment (browsers never send that to a server). */
  const accessLink = (secret: string) => `${config.publicUrl}${web!.page}#k=${encodeURIComponent(secret)}`;
  /** A failure inside a control action: logged and passed to the error hook like a handler's. */
  const onFailure = (where: string, channelId: string) => (e: unknown) => {
    logs.handler.error("failed", `${where} failed`, { channel: channelId, where }, e);
    onError(e, { where, channelId });
  };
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
    messages: messages.control,
    settingErrors: messages.settings.errors,
  });

  const pipeline = createPipeline(def, rt, log, metrics, onError, atomically, {
    tuning,
    messages,
    ...(def.control ? { control: { core: control, ...(def.control.chat ? { chat: def.control.chat } : {}), link: rt.control.link } } : {}),
  });
  metrics.observe({ installs: () => installs.size, connected: () => installs.connected, queued: () => installs.waiting });

  /** Every event, from the gateway or a test: a stream start or end updates the channel's live status first. */
  function handleEvent(ev: any) {
    // The streamer removed the bot. Joystick sends this on the connection that is about to stop working.
    const gone = parseUninstall(ev);
    if (gone) {
      dropHeldTips(gone.channelId); // before anything that writes: removing the install can fail on a busy database
      return installs.remove(gone.channelId, "Joystick sent uninstalled");
    }
    const se = parseStreamEvent(ev);
    const change = se ? liveChange(se.type) : undefined;
    if (se && change !== undefined) {
      live.set(se.channelId, change);
      // A repeat of an event changes nothing (a second start within minutes is the same stream; a second end finds
      // none open), so this needs no deduplication of its own.
      if (rt.isInstalled(se.channelId))
        pipeline.streamChange(se.channelId, change ? streams.start(se.channelId, "event") : streams.end(se.channelId));
    }
    // One trace per event: what the bot does about it (its handler, database writes, calls to Joystick) hangs off this.
    try {
      withSpan(
        "joystick.event",
        {
          "joystick.event.type": String(ev?.type ?? ev?.event ?? "unknown").slice(0, 40),
          ...(ev?.channel_id != null ? { "joystick.channel.id": String(ev.channel_id) } : {}),
          ...(typeof ev?.id === "string" ? { "joystick.event.id": ev.id } : {}),
        },
        () => pipeline.handleEvent(ev),
      );
    } catch (e) {
      // Not a bot's handler (those are caught where they run): the SDK itself failed on this event, such as the
      // database refusing a write. Said once, with the channel, and passed to the error hook like any other.
      const channelId = ev?.channel_id != null ? String(ev.channel_id) : undefined;
      logs.event.error("failed", "an event couldn't be handled", { ...(channelId ? { channel: channelId } : {}), type: String(ev?.type ?? ev?.event ?? "unknown").slice(0, 40) }, e);
      onError(e, { where: "event", ...(channelId ? { channelId } : {}) });
    }
  }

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
    control: web ? { core: control, options: web, unknownLink: messages.control.unknownLink, onFailure } : null,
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
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  let startedAt = Date.now();

  /** One line a minute: gateway state, event counts since the last line, memory. Counts and ids only. */
  function heartbeat() {
    const mem = process.memoryUsage();
    logs.bot.info("reported", "heartbeat", {
      installs: installs.size,
      connected: installs.connected,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      rss_mb: Math.round(mem.rss / 1048576),
      heap_mb: Math.round(mem.heapUsed / 1048576),
      tips_held: pipeline.parked, // tips the database couldn't take in yet: should be 0
      ...pipeline.takeStats(),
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
    resetCooldowns: pipeline.resetCooldowns,
    /** Tries again the tips whose handler failed and whose wait is over (a running bot does this every second). */
    retryPending: pipeline.retryPending,
    /** For tests: the streamer revokes access (tokens deleted, then the bot's onUninstall). */
    revoke(channelId: string) {
      for (const i of store.installs.all()) if (i.channelId === channelId) store.installs.remove(i.id);
      uninstalled(channelId);
    },
    start() {
      if (!config.clientId || !config.clientSecret)
        logs.config.warn("credentials_misconfigured", "JOYSTICK_CLIENT_ID / JOYSTICK_CLIENT_SECRET not set");
      store.installs.tidy();
      const all = store.installs.all();
      startedAt = Date.now();
      logs.bot.info("installs_started", `starting ${all.length} install(s)`, { build: BUILD, bun: Bun.version, installs: all.length, ids: all.map((i) => i.id).join(",") || "none" });
      for (const i of all) installs.start(i);
      running = true;
      const housekeeping = () => {
        try {
          store.pruneSeen();
          // Tips that were given up on name a viewer: they are kept a month for whoever runs the bot, then removed.
          store.outgoing.prune(tuning.outboxMaxWaitMs); // too stale to say: the text can name viewers, so it isn't kept
          const old = store.pending.prune(tuning.tipsAbandonedKeepMs, pipeline.unhandledNote);
          if (old) logs.cleanup.warn("tips_removed", "tips never handled were removed after being kept", { count: old, kept_days: Math.round(tuning.tipsAbandonedKeepMs / 86_400_000) });
        } catch (e) {
          logs.cleanup.error("failed", "hourly clean-up failed", {}, e);
        }
      };
      housekeeping();
      prune = setInterval(housekeeping, tuning.housekeepingMs);
      ipPrune = setInterval(pruneVisitors, tuning.webRateWindowMs);
      // Tips left unfinished (a failed handler, or a restart mid-way) are picked up again when their wait is over.
      retry = setInterval(() => {
        try {
          pipeline.retryPending();
        } catch (e) {
          logs.tip.error("retry_scan_failed", "couldn't look for tips to retry", {}, e);
          onError(e, { where: "retryPending" });
        }
      }, tuning.retryPassMs);
      // One bad tick (a busy db, a bot bug) is logged, not allowed to crash the process and every channel with it.
      const onTick = def.onTick;
      if (onTick)
        tick = setInterval(() => {
          try {
            const r: unknown = onTick();
            if (r instanceof Promise) r.catch((e) => (logs.handler.error("failed", "onTick failed", { where: "onTick" }, e), onError(e, { where: "onTick" })));
          } catch (e) {
            logs.handler.error("failed", "onTick failed", { where: "onTick" }, e);
            onError(e, { where: "onTick" });
          }
        }, tuning.tickMs);
      heartbeatTimer = setInterval(heartbeat, tuning.heartbeatMs);
      liveTimer = setInterval(checkAllLive, tuning.liveCheckMs);
      checkAllLive();
      // Process managers and container runtimes stop a process with SIGTERM and kill it some seconds later. Shutting
      // down at once keeps a restart's gap down to the new process's start-up instead of that wait.
      process.once("SIGTERM", () => void bot.shutdown("SIGTERM"));
      process.once("SIGINT", () => void bot.shutdown("SIGINT"));
      // Log-only: says how the process ended (a crash shows its exit code). It doesn't change how or when it exits.
      process.once("exit", (code) => logs.bot.info("stopped", "exiting", { code, uptime_s: Math.round((Date.now() - startedAt) / 1000) }));
      // With the test routes on, the server only answers this machine, whatever PUBLIC_URL says: they let whoever can
      // reach them act as any streamer.
      // A name can resolve to one address family only ("localhost" is ::1 alone on some machines): an address is used.
      const asked = config.host === "localhost" ? "127.0.0.1" : config.host?.replace(/^\[|\]$/g, "");
      // Unset with the test routes on: the loopback address PUBLIC_URL itself points at.
      const hostname = asked ?? (config.enableTestRoutes ? (new URL(config.publicUrl).hostname.replace(/^\[|\]$/g, "") === "::1" ? "::1" : "127.0.0.1") : undefined);
      app.listen({ port: config.port, maxRequestBodySize: config.maxRequestBodyBytes, ...(hostname ? { hostname } : {}) });
      const shown = !hostname ? "localhost" : hostname.includes(":") ? `[${hostname}]` : hostname;
      logs.bot.info("started", `${def.info.emoji} ${def.info.name} on http://${shown}:${config.port}`, { port: config.port, host: hostname ?? "every interface", public: config.publicUrl });
    },
    stop() {
      clearInterval(tick);
      clearInterval(retry);
      clearInterval(prune);
      clearInterval(ipPrune);
      clearInterval(heartbeatTimer);
      clearInterval(liveTimer);
      liveTimer = undefined;
      running = false;
      pipeline.close();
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
      logs.bot.info("stopping", `stopping on ${signal}`, { signal, queued: installs.waiting, handlers: pipeline.busy });
      const until = Date.now() + drainMs;
      // Handlers still at work finish first (they may queue chat), then what is queued goes out: both within `drainMs`.
      await Promise.race([pipeline.idle(), Bun.sleep(drainMs)]);
      while (installs.waiting > 0 && Date.now() < until) await Bun.sleep(100);
      if (pipeline.busy > 0 || installs.waiting > 0)
        logs.bot.warn("work_lost", "stopping with work unfinished: tips are kept and retried at the next start; other handlers and queued chat are lost", { handlers: pipeline.busy, queued: installs.waiting });
      try {
        bot.stop();
        // A token refresh Joystick is still answering must be stored before the database closes: Joystick has already
        // retired the old token, so losing the new one loses the install. Its request times out by itself.
        // Almost always there is nothing to wait for. When there is, it is worth several seconds: Joystick has already
        // retired the old token, so losing the new one loses the install.
        const waited = await Promise.race([installs.settled().then(() => true), Bun.sleep(tuning.shutdownRefreshWaitMs).then(() => false)]);
        if (!waited) logs.bot.error("token_refresh_lost", "stopping while a token refresh is still unanswered: if Joystick completes it, that install's new tokens are lost");
        if (app.server) await Promise.race([app.stop().catch(() => {}), Bun.sleep(tuning.serverStopWaitMs)]);
        db.$client.close();
      } catch (e) {
        logs.bot.error("stop_failed", "clean stop failed", {}, e);
      }
      if (def.onShutdown) {
        try {
          await Promise.race([Promise.resolve().then(() => def.onShutdown!()), Bun.sleep(tuning.shutdownHookMs)]);
        } catch (e) {
          logs.handler.error("failed", "onShutdown failed", { where: "onShutdown" }, e);
        }
      }
      exit(0);
    },
  };
  return bot;
}

export type Bot = ReturnType<typeof createBot>;
