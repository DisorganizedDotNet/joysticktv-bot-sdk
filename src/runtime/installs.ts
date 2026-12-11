// The bot's installs while it runs: the bot's one gateway connection, a paced queue of outgoing chat per channel, each
// install's token for REST calls, and removing an install when the streamer takes the bot away.
//
// One connection serves the whole bot, as Joystick's docs require ("One connection serves your whole application"):
// every channel's events arrive on it. Joystick takes an action on it only for the channel whose token opened it, so
// each channel's chat goes out through the REST API with that channel's own token (`post`), not over the connection.
import { JoystickApiError } from "../joystick/http";
import { Gateway } from "../joystick/gateway";
import { tokenScope, type OAuth } from "../joystick/oauth";
import type { Tuning } from "./tuning";
import type { Install, Store } from "../storage/store";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import type { BotConfig } from "./config";
import { Outbox, type DropReason, type Journal, type JournalPause, type MessageKind, type Outgoing } from "./outbox";

export type InstallsOptions = {
  store: Store;
  oauth: OAuth;
  config: BotConfig;
  log: Logger;
  metrics: Metrics;
  /** Names the bot in the gateway's own log lines. */
  tag: string;
  /** An event for one of the bot's channels, from the bot's connection. */
  onEvent(ev: any): void;
  /** Posts a queued message in its channel, with that channel's own token (the REST API: see `restChat`). */
  post(channelId: string, msg: Outgoing): void;
  /** A channel's connection is gone (what was known about it, such as being live, no longer holds). */
  onClosed(channelId: string): void;
  /** No install is left for the channel: its tokens are already deleted. */
  onGone(channelId: string): void;
  /** A connection for a known channel was just started. */
  onStarted?(channelId: string): void;
  /** A queued message went out, or left its queue unsent (for the bot's send log). */
  onSent?(channelId: string, kind: MessageKind): void;
  onUnsent?(channelId: string, reason: DropReason, count: number): void;
  /** Joystick refused an action (already logged; for the heartbeat's count). */
  onRefused?(): void;
  /** The bot's timings and limits. */
  tuning: Tuning;
};

export function createInstalls(o: InstallsOptions) {
  const { store, oauth, config, log, metrics } = o;
  const say = sdkLog(log, "install");
  const gateways = new Map<number, Gateway>();
  const outboxes = new Map<Gateway, Outbox>();
  const byChannel = new Map<string, Gateway>();

  /** Stops a connection and drops what it still had queued. */
  const stopGateway = (gw: Gateway | undefined) => {
    if (!gw) return;
    gw.stop();
    outboxes.get(gw)?.clear();
    outboxes.delete(gw);
  };

  /** Shared by every channel's queue: when the database is busy for one of them, it is busy for all. */
  const journalPause: JournalPause = { until: 0 };
  /** Waiting chat is recorded in the bot's database, so a restart doesn't lose it. */
  const journal: Journal = { add: (channelId, msg, at) => store.outgoing.add(channelId, msg, at), take: (row, channelId, msg, at) => store.outgoing.take(row, channelId, msg, at) };

  // Every install has a Gateway, which keeps its tokens fresh, but only one of them, the carrier, holds a socket: the
  // bot's one connection. Every channel's events arrive on it. If the carrier's install goes away, or Joystick refuses
  // its token, another install takes over.
  let carrier: Gateway | undefined;
  let handovers = 0;
  let handoverTimer: ReturnType<typeof setTimeout> | undefined;
  const installOf = new Map<Gateway, number>();
  /** Makes `next` the carrier (or nobody, when no install is left). `why`: what took the last one away, if one was. */
  function carry(next: Gateway | undefined, why?: string) {
    if (carrier === next) return;
    const previous = carrier;
    if (previous && [...gateways.values()].includes(previous)) previous.closeSocket();
    carrier = next;
    if (!next) return;
    next.openSocket();
    if (why) say.info("connection_changed", `the bot's connection moved to another install: ${why}`, { install: installOf.get(next) });
  }
  /** The install after `after` (or the first), going round. */
  function nextCarrier(after?: Gateway): Gateway | undefined {
    const all = [...gateways.values()];
    return all.length ? all[(all.indexOf(after as Gateway) + 1) % all.length] : undefined;
  }
  /** Called after an install's gateway has left `gateways`: if it carried the connection, another takes over. */
  function gone(gw: Gateway | undefined, why: string) {
    if (gw) installOf.delete(gw);
    if (gw && carrier === gw) (carrier = undefined), carry(nextCarrier(), why);
  }

  const refreshing = new Map<number, Promise<string>>();
  /** Goes up every time everything is stopped, so a start that was waiting on something knows not to go ahead. */
  let epoch = 0;
  /** A channel's access token. A running gateway owns its install's refreshes; without one, refresh here (once at a time). */
  async function token(channelId: string, force: boolean): Promise<string> {
    const gw = byChannel.get(channelId);
    if (gw) return gw.token(force);
    const install = store.installs.byChannel(channelId);
    if (!install) throw new JoystickApiError(0, "channel not installed", "TOKEN", channelId);
    if (!force && install.expiresAt - Date.now() > o.tuning.refreshEarlyMs) return install.accessToken;
    let p = refreshing.get(install.id);
    if (!p) {
      p = oauth
        .refresh(install.refreshToken)
        .then((t) => {
          store.installs.rotate(install.id, { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt }, install.refreshToken);
          const scope = t.scope ?? tokenScope(t.accessToken);
          if (scope) store.channels.setScope(channelId, scope);
          return t.accessToken;
        })
        .finally(() => refreshing.delete(install.id));
      refreshing.set(install.id, p);
    }
    return p;
  }

  /** No install is left for the channel: stop its connections and delete its tokens, then say so. */
  function remove(channelId: string, why: string) {
    const rows = store.installs.all().filter((i) => i.channelId === channelId);
    if (!rows.length) return;
    const stopped: (Gateway | undefined)[] = [];
    try {
      for (const i of rows) {
        const gw = gateways.get(i.id);
        stopGateway(gw);
        gateways.delete(i.id);
        stopped.push(gw);
        store.installs.remove(i.id);
      }
    } finally {
      // Whatever happened to the rows (a busy database), a stopped connection never stays the bot's only one.
      for (const gw of stopped) gone(gw, "its install was removed");
    }
    byChannel.delete(channelId);
    uninstallAsked.delete(channelId);
    say.info("removed", `install removed: ${why}`, { channel: channelId, installs: rows.map((i) => i.id).join(",") });
    o.onClosed(channelId);
    o.onGone(channelId);
  }

  // Joystick says "This bot has not been installed" when the streamer removed the bot and the `uninstalled` event was
  // missed (the bot was down). That wording isn't documented, so it only prompts a question: Joystick's token
  // introspection is, and the install is removed only if it says the tokens are dead.
  const uninstallAsked = new Map<string, number>();
  async function confirmUninstalled(channelId: string) {
    const install = store.installs.byChannel(channelId);
    if (!install || Date.now() - (uninstallAsked.get(channelId) ?? 0) < o.tuning.uninstallRecheckMs) return;
    uninstallAsked.set(channelId, Date.now());
    try {
      // Both of its tokens must be dead: an access token alone can simply have expired.
      const [access, refresh] = await Promise.all([oauth.introspect(install.accessToken), oauth.introspect(install.refreshToken)]);
      if (access.active || refresh.active) return;
    } catch (e) {
      return say.warn("validity_check_failed", "couldn't ask Joystick whether the install is still valid", { channel: channelId }, e);
    }
    remove(channelId, "token no longer valid");
  }

  function start(install: Install) {
    // A refresh made without a gateway (a REST call before the bot started) may still be waiting on Joystick. A
    // gateway started now would hold the token that refresh is about to retire, so it starts once that has settled,
    // from the row as it is then.
    const refresh = refreshing.get(install.id);
    if (refresh) {
      const asked = epoch;
      void refresh
        .catch(() => {})
        .then(() => {
          if (asked !== epoch) return; // everything was stopped meanwhile: nothing starts behind a stop
          try {
            const row = store.installs.all().find((i) => i.id === install.id);
            if (row) start(row);
          } catch (e) {
            say.error("start_failed", "couldn't start an install's connection after its token refresh", { install: install.id }, e);
          }
        });
      return;
    }
    const replaced = gateways.get(install.id);
    stopGateway(replaced);
    if (replaced) installOf.delete(replaced);
    const gw: Gateway = new Gateway({
      install,
      oauth,
      socket: false, // only the carrier opens one (see carry)
      onUnauthorized: () => {
        // Joystick refuses this install's token and no new one could be had. With other installs to carry the
        // connection, one of them takes over, after a wait that grows while none of them gets in.
        if (carrier !== gw || gateways.size < 2) return;
        gw.closeSocket();
        carrier = undefined;
        clearTimeout(handoverTimer);
        handoverTimer = setTimeout(() => !carrier && carry(nextCarrier(gw), "Joystick refused the last one's token"), Math.min(o.tuning.gatewayReconnectMaxMs, o.tuning.gatewayReconnectBaseMs * 2 ** handovers++));
      },
      saveTokens: (id, tokens, stored) => store.installs.rotate(id, tokens, stored),
      tag: o.tag,
      log,
      url: config.joystickGatewayUrl,
      times: {
        staleMs: o.tuning.gatewayStaleMs,
        watchdogMs: o.tuning.gatewayWatchdogMs,
        freshCheckMs: o.tuning.tokenCheckMs,
        refreshEarlyMs: o.tuning.refreshEarlyMs,
        refreshRetryMs: o.tuning.refreshRetryMs,
        refreshRetryMaxMs: o.tuning.refreshRetryMaxMs,
        accessCheckMs: o.tuning.gatewayAccessCheckMs,
        reconnectBaseMs: o.tuning.gatewayReconnectBaseMs,
        reconnectMaxMs: o.tuning.gatewayReconnectMaxMs,
      },
      onConnected: () => {
        handovers = 0;
        for (const box of outboxes.values()) box.resume();
      },
      onEvent: (ev) => {
        // The one connection brings every channel's events. Only channels this bot holds an install for are its to
        // handle (the same Joystick application may be installed on channels another copy of the bot looks after).
        if (gw !== carrier) return;
        if (ev?.channel_id != null && !byChannel.has(String(ev.channel_id))) return;
        o.onEvent(ev);
      },
      onRevoked: () => {
        // Streamer revoked access: forget their tokens, as a privacy policy will promise. This comes first and may
        // throw (a busy database): nothing else has changed then, and the gateway tries again later.
        store.installs.remove(install.id);
        gateways.delete(install.id);
        outboxes.get(gw)?.clear();
        outboxes.delete(gw);
        for (const [ch, g] of byChannel) if (g === gw) (byChannel.delete(ch), o.onClosed(ch));
        gone(gw, "its install was revoked");
        say.info("revocation_received", "access revoked; tokens deleted", { install: install.id, channel: install.channelId ?? undefined });
        if (install.channelId && !store.installs.byChannel(install.channelId)) o.onGone(install.channelId);
      },
      onScope: (scope) => install.channelId && store.channels.setScope(install.channelId, scope),
      onError: () => (metrics.refusedAction(), o.onRefused?.()),
      onDisconnected: (code) => metrics.disconnect(code),
      onRefresh: (result) => metrics.tokenRefresh(result),
    });
    gateways.set(install.id, gw);
    installOf.set(gw, install.id);
    // Chat goes out through the REST API with the channel's own token, so it doesn't wait for the connection.
    const box = new Outbox((channelId, msg) => (byChannel.has(channelId) ? (o.post(channelId, msg), true) : false), config.sendIntervalMs, config.sendQueueMax, log.child({ install: install.id }), (reason, count, channelId) => (metrics.dropped(reason, count), o.onUnsent?.(channelId, reason, count)), {
      ...(o.onSent ? { onSent: o.onSent } : {}),
      journal,
      journalPause,
      maxWaitMs: o.tuning.outboxMaxWaitMs,
      maxTipsWaiting: o.tuning.outboxMaxTipsWaiting,
      journalBusyMs: o.tuning.outboxJournalBusyMs,
      retryMs: o.tuning.outboxRetryMs,
    });
    outboxes.set(gw, box);
    if (!install.channelId) say.warn("events_lost", "this install's token doesn't name its channel: its events can't be told apart from other channels' and are not handled", { install: install.id });
    if (install.channelId) {
      const channelId = install.channelId;
      // What was waiting to go out when the bot last stopped (or when this channel's connection was replaced).
      box.restore(channelId, () => store.outgoing.forChannel(channelId));
      byChannel.set(install.channelId, gw);
      // Neither of these may keep the connection from starting: a gateway that is registered but never started is a
      // channel that stays dark, and it could be the one carrying the whole bot.
      const setUp = (what: string, fn: () => void) => {
        try {
          fn();
        } catch (e) {
          say.error("setup_failed", `part of an install's set-up failed (${what}); its connection is started anyway`, { install: install.id, channel: install.channelId }, e);
        }
      };
      setUp("recording its permissions", () => {
        const scope = tokenScope(install.accessToken);
        if (scope) store.channels.setScope(channelId, scope);
      });
      setUp("the started callback", () => o.onStarted?.(channelId));
    }
    // Last, with nothing after it that can fail: a carrier that was chosen but never started would leave the whole bot
    // without a connection.
    if (!carrier || !installOf.has(carrier)) carry(gw);
    gw.start();
    say.info("started", "install's connection started", { install: install.id, ...(install.channelId ? { channel: install.channelId } : {}) });
  }

  return {
    start,
    remove,
    confirmUninstalled,
    token,
    /**
     * Queues a chat message or whisper for the channel. False when the channel has no connection. `recorded`: the
     * caller already wrote it to the journal (see `Outbox.enqueue`).
     */
    send(channelId: string, msg: Outgoing, recorded?: { row?: number; at: number }): boolean {
      const gw = byChannel.get(channelId);
      if (!gw) return false;
      outboxes.get(gw)?.enqueue(channelId, msg, recorded);
      return true;
    },
    /**
     * Sends a gateway action for the channel now (one with no REST endpoint, such as `unmute_user`). Joystick takes an
     * action on the connection only for the channel whose token opened it, so for any other channel this is false.
     */
    action: (channelId: string, data: Record<string, unknown>) => {
      return (!!carrier && byChannel.get(channelId) === carrier && carrier.action(data)) || false;
    },
    /** Ends the install at Joystick, then removes it here. False if the channel has none. */
    async uninstall(channelId: string) {
      const install = store.installs.byChannel(channelId);
      if (!install) return false;
      try {
        await oauth.revoke(install.refreshToken);
      } catch (e) {
        // The tokens are deleted here either way: without them the bot can't act for the channel again.
        say.warn("revoke_failed", "couldn't end the install at Joystick", { channel: channelId }, e);
      }
      remove(channelId, "uninstalled by the bot");
      return true;
    },
    /** Channels with a connection right now. */
    channels: () => [...byChannel.keys()],
    get size() {
      return gateways.size;
    },
    /** Installs reachable right now: all of them while the bot's connection is up, none while it is down. */
    get connected() {
      return carrier?.connected ? gateways.size : 0;
    },
    /** Messages still queued to go out, in every channel. */
    get waiting() {
      let n = 0;
      for (const box of outboxes.values()) n += box.waiting;
      return n;
    },
    stopAll() {
      epoch++;
      clearTimeout(handoverTimer);
      carrier = undefined;
      for (const gw of gateways.values()) stopGateway(gw);
    },
    /**
     * Settles when no token refresh is still waiting on Joystick and every refreshed token has been stored. A stopping
     * bot waits for this before it closes the database: a token refreshed but not stored is a lost install.
     */
    settled: () => Promise.allSettled([...[...gateways.values()].map((gw) => gw.settled()), ...refreshing.values()]).then(() => undefined),
  };
}

export type Installs = ReturnType<typeof createInstalls>;
