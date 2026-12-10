// createBot: puts the pieces together. The Joystick connections (runtime/installs), live status (runtime/live), the
// event pipeline (runtime/pipeline), storage and the web server (web/server), and the timers that keep them going.
import { NotFoundError } from "elysia";
import { statSync } from "node:fs";
import { liveChange, parseStreamEvent, parseUninstall } from "./joystick/events";
import { createJoystickApi } from "./joystick/http";
import { createOAuth, tokenChannel, type Fetch } from "./joystick/oauth";
import { joystickClient } from "./joystick/rest";
import type { VerbSpec, Verbs } from "./runtime/commands";
import { loadConfig, type BotConfig } from "./runtime/config";
import { createInstalls } from "./runtime/installs";
import { createLive } from "./runtime/live";
import { createStreams } from "./runtime/streams";
import { MAX_WAIT_MS } from "./runtime/outbox";
import { createPipeline, HELP_COOLDOWN } from "./runtime/pipeline";
import { systemClock, type Clock } from "./runtime/safety/limits";
import { chatSafe } from "./runtime/safety/safe-text";
import { builtInSettings, hexColor, resolveSettings, type SettingsSchema, type SettingsValues } from "./runtime/settings";
import type { BotDefinition, ChannelCtx, Runtime, Sender } from "./runtime/types";
import { openDb } from "./storage/db";
import { createStore } from "./storage/store";
import { safeErrorHook } from "./telemetry/errors";
import { createFlags } from "./telemetry/flags";
import { createLogger, type Logger, type LogSink } from "./telemetry/log";
import { createMetrics } from "./telemetry/metrics";
import { withSpan } from "./telemetry/tracing";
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

/** How often a running bot writes its `bot.heartbeat` line (gateway state and event counts). */
export const HEARTBEAT_MS = 60_000;
/**
 * How long a stopping bot waits for a token refresh Joystick hasn't answered yet. With the 3 seconds for handlers and
 * queued chat and the 5 for `onShutdown`, a bot can take up to about 16 seconds to stop in the worst case: give it that
 * (a container's stop grace period, a service's stop timeout) so it isn't killed first.
 */
export const REFRESH_WAIT_MS = 8000;
/** How long `onShutdown` may take before the process exits anyway. */
export const SHUTDOWN_HOOK_MS = 5000;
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

export function createBot<S extends SettingsSchema = {}, V extends Verbs = Verbs>(def: BotDefinition<S, V>, opts: BotOptions = {}) {
  checkCommands(def);
  checkSettings(def);
  const config = { ...loadConfig({ dbPath: `${def.info.slug}.sqlite` }), ...opts.config };
  // The test routes let anyone who can reach the bot send it chat and tips as anybody, the streamer included. On a
  // public address that hands out every channel's control link, so they are refused there.
  if (config.enableTestRoutes && !isLocalUrl(config.publicUrl))
    throw new Error(`${def.info.slug}: ENABLE_TEST_ROUTES is on but PUBLIC_URL (${config.publicUrl}) is not a local address. The test routes let anyone act as any streamer: turn them off, or use localhost or a .test name.`);
  // And they are only ever served to this machine, whatever address is asked for.
  if (config.enableTestRoutes && config.host && !["127.0.0.1", "::1", "[::1]", "localhost"].includes(config.host))
    throw new Error(`${def.info.slug}: ENABLE_TEST_ROUTES is on but HOST (${config.host}) is not this machine only. Use 127.0.0.1, or turn the test routes off.`);
  const clock = opts.clock ?? systemClock;
  const log: Logger = createLogger(def.info.slug, {}, opts.logSink);
  const metrics = createMetrics(def.info.slug);
  const onError = safeErrorHook(def.onError, log);
  const db = openDb(config.dbPath, def.schema ?? {}, def.migrationsFolder);
  const store = createStore(db, clock, tokenChannel);
  const streams = createStreams(store, () => clock.now());
  // A new database is created for the bot's user alone; one that was already there keeps the permissions it has. If
  // those let others read it, say so: it holds every streamer's tokens.
  if (config.dbPath !== ":memory:" && config.dbPath !== "" && !config.dbPath.startsWith("file:")) {
    try {
      const mode = statSync(config.dbPath).mode & 0o777;
      if (mode & 0o007) log.warn("db.permissions", "the database file can be read by other users on this machine; it holds every streamer's tokens (chmod 600 it unless that is intended)", { mode: mode.toString(8) });
    } catch {}
  }
  const fetchImpl: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const oauth = createOAuth(config, def.scopes, fetchImpl);

  const botSchema = (def.settings ?? {}) as S;
  const cooldowns = cooldownSettings(def);
  const fullSchema: SettingsSchema = { ...builtInSettings, ...cooldowns, ...botSchema };
  const groups: Record<string, string> = {};
  for (const k of Object.keys(builtInSettings)) groups[k] = k === "modsGetControlLink" ? "Control link" : "Spam protection";
  for (const k of Object.keys(cooldowns)) groups[k] = "Command cooldowns";

  /** Tips for the channel that are still held in memory are never handled. Touches no database, so it can't fail. */
  function dropHeldTips(channelId: string) {
    const held = pipeline.forgetChannel(channelId);
    if (held) log.warn("pending.removed", "tips still waiting to be stored were dropped with the channel", { channel: channelId, count: held });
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
    if (dropped) log.warn("pending.removed", "unhandled tips were removed with the channel", { channel: channelId, count: dropped });
    // Nothing more will be heard from the channel: its stream (if one was on) ends here, so a reinstall starts afresh.
    const ended = streams.end(channelId);
    if (ended.ended) pipeline.streamChange(channelId, ended);
    try {
      def.onUninstall?.(channelId);
    } catch (e) {
      log.error("handler.failed", "onUninstall failed", { channel: channelId, where: "onUninstall" }, e);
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
    log.warn("send.dropped_no_gateway", "no gateway for channel; dropped a message", { channel: channelId, kind: msg.kind });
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
      log.warn("outbox.journal_failed", "outgoing chat couldn't be recorded: it waits in memory only", { channel: channelId }, e);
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
        log.error("send.failed", "a chat message couldn't be queued", {}, e);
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
    joystickApi: createJoystickApi({ fetch: fetchImpl, token: installs.token, onCall: (c) => metrics.rest(c.method, c.route, c.status, c.seconds) }),
    joystick: (channelId) => joystickClient(rt.joystickApi, channelId, (data) => installs.action(channelId, data)),
    uninstall: (channelId) => installs.uninstall(channelId),
    async whisper(channelId, username, text) {
      // Through the REST API: Joystick refuses public bot messages that link to a domain it hasn't allowed, but delivers whispers.
      if (!store.channels.find(channelId)?.scope?.split(/\s+/).includes("chat:whisper:write")) return false;
      try {
        const answer = await rt.joystickApi<{ sent?: unknown } | null>(channelId, "POST", "/chat/whispers", { username, text: chatSafe(text) });
        // Joystick can accept the request and still not deliver the whisper. That is not "sent".
        if (answer?.sent === false) {
          log.warn("whisper.failed", "Joystick did not send the whisper", { channel: channelId, detail: "sent: false" });
          return false;
        }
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
    liveNow: (channelId) => live.now(channelId),
    streams: { current: (channelId) => streams.current(channelId) },
    isStreamer: (channelId, username) => {
      const owner = store.channels.find(channelId)?.streamerName;
      return !!owner && owner.trim().toLowerCase() === username.trim().toLowerCase();
    },
    log,
    flags: createFlags(def.info.slug),
  };

  const pipeline = createPipeline(def, rt, log, metrics, onError, atomically);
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
      log.error("event.failed", "an event couldn't be handled", { ...(channelId ? { channel: channelId } : {}), type: String(ev?.type ?? ev?.event ?? "unknown").slice(0, 40) }, e);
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
    fullSchema,
    groups,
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
    log.info("bot.heartbeat", "heartbeat", {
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
        log.warn("config.missing_credentials", "JOYSTICK_CLIENT_ID / JOYSTICK_CLIENT_SECRET not set");
      store.installs.tidy();
      const all = store.installs.all();
      startedAt = Date.now();
      log.info("bot.start", `starting ${all.length} install(s)`, { build: BUILD, bun: Bun.version, installs: all.length, ids: all.map((i) => i.id).join(",") || "none" });
      for (const i of all) installs.start(i);
      running = true;
      const housekeeping = () => {
        try {
          store.pruneSeen();
          // Tips that were given up on name a viewer: they are kept a month for whoever runs the bot, then removed.
          store.outgoing.prune(MAX_WAIT_MS); // too stale to say: the text can name viewers, so it isn't kept
          const old = store.pending.prune(30 * 86_400_000, pipeline.unhandledNote);
          if (old) log.warn("pending.pruned", "tips that arrived more than 30 days ago and were never handled were removed", { count: old });
        } catch (e) {
          log.error("housekeeping.failed", "hourly clean-up failed", {}, e);
        }
      };
      housekeeping();
      prune = setInterval(housekeeping, 3_600_000);
      ipPrune = setInterval(pruneVisitors, 60_000);
      // Tips left unfinished (a failed handler, or a restart mid-way) are picked up again when their wait is over.
      retry = setInterval(() => {
        try {
          pipeline.retryPending();
        } catch (e) {
          log.error("tip.retry_failed", "couldn't look for tips to retry", {}, e);
          onError(e, { where: "retryPending" });
        }
      }, 1000);
      // One bad tick (a busy db, a bot bug) is logged, not allowed to crash the process and every channel with it.
      const onTick = def.onTick;
      if (onTick)
        tick = setInterval(() => {
          try {
            const r: unknown = onTick();
            if (r instanceof Promise) r.catch((e) => (log.error("tick.failed", "tick failed", {}, e), onError(e, { where: "onTick" })));
          } catch (e) {
            log.error("tick.failed", "tick failed", {}, e);
            onError(e, { where: "onTick" });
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
      // With the test routes on, the server only answers this machine, whatever PUBLIC_URL says: they let whoever can
      // reach them act as any streamer.
      // A name can resolve to one address family only ("localhost" is ::1 alone on some machines): an address is used.
      const asked = config.host === "localhost" ? "127.0.0.1" : config.host?.replace(/^\[|\]$/g, "");
      // Unset with the test routes on: the loopback address PUBLIC_URL itself points at.
      const hostname = asked ?? (config.enableTestRoutes ? (new URL(config.publicUrl).hostname.replace(/^\[|\]$/g, "") === "::1" ? "::1" : "127.0.0.1") : undefined);
      app.listen({ port: config.port, maxRequestBodySize: config.maxRequestBodyBytes, ...(hostname ? { hostname } : {}) });
      const shown = !hostname ? "localhost" : hostname.includes(":") ? `[${hostname}]` : hostname;
      log.info("bot.listening", `${def.info.emoji} ${def.info.name} on http://${shown}:${config.port}`, { port: config.port, host: hostname ?? "every interface", public: config.publicUrl });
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
      const { drainMs = 3000, exit = (code: number) => process.exit(code) } = o;
      if (shuttingDown) return;
      shuttingDown = true;
      log.info("bot.stopping", `stopping on ${signal}`, { signal, queued: installs.waiting, handlers: pipeline.busy });
      const until = Date.now() + drainMs;
      // Handlers still at work finish first (they may queue chat), then what is queued goes out: both within `drainMs`.
      await Promise.race([pipeline.idle(), Bun.sleep(drainMs)]);
      while (installs.waiting > 0 && Date.now() < until) await Bun.sleep(100);
      if (pipeline.busy > 0 || installs.waiting > 0)
        log.warn("bot.stopping_unfinished", "stopping with work unfinished: tips are kept and retried at the next start; other handlers and queued chat are lost", { handlers: pipeline.busy, queued: installs.waiting });
      try {
        bot.stop();
        // A token refresh Joystick is still answering must be stored before the database closes: Joystick has already
        // retired the old token, so losing the new one loses the install. Its request times out by itself.
        // Almost always there is nothing to wait for. When there is, it is worth several seconds: Joystick has already
        // retired the old token, so losing the new one loses the install.
        const waited = await Promise.race([installs.settled().then(() => true), Bun.sleep(REFRESH_WAIT_MS).then(() => false)]);
        if (!waited) log.error("bot.stopping_unfinished", "stopping while a token refresh is still unanswered: if Joystick completes it, that install's new tokens are lost");
        if (app.server) await Promise.race([app.stop().catch(() => {}), Bun.sleep(500)]);
        db.$client.close();
      } catch (e) {
        log.error("bot.stop_failed", "clean stop failed", {}, e);
      }
      if (def.onShutdown) {
        try {
          await Promise.race([Promise.resolve().then(() => def.onShutdown!()), Bun.sleep(SHUTDOWN_HOOK_MS)]);
        } catch (e) {
          log.error("bot.shutdown_hook_failed", "onShutdown failed", {}, e);
        }
      }
      exit(0);
    },
  };
  return bot;
}

export type Bot = ReturnType<typeof createBot>;
