// The bot's installs while it runs: one gateway connection and one paced queue of outgoing chat per install, the
// install's token for REST calls, and removing an install when the streamer takes the bot away.
import { JoystickApiError } from "../joystick/http";
import { Gateway } from "../joystick/gateway";
import { REFRESH_EARLY_MS, tokenScope, type OAuth } from "../joystick/oauth";
import type { Install, Store } from "../storage/store";
import type { Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import type { BotConfig } from "./config";
import { Outbox, type Outgoing } from "./outbox";

export type InstallsOptions = {
  store: Store;
  oauth: OAuth;
  config: BotConfig;
  log: Logger;
  metrics: Metrics;
  /** Names the bot in the gateway's own log lines. */
  tag: string;
  /** An event for a channel, from that channel's own connection. */
  onEvent(ev: any): void;
  /** A channel's connection is gone (what was known about it, such as being live, no longer holds). */
  onClosed(channelId: string): void;
  /** No install is left for the channel: its tokens are already deleted. */
  onGone(channelId: string): void;
  /** A connection for a known channel was just started. */
  onStarted?(channelId: string): void;
  /** Joystick refused an action (already logged; for the heartbeat's count). */
  onRefused?(): void;
};

/** A queued message as the gateway action that sends it. */
const asAction = (channelId: string, msg: Outgoing) =>
  msg.kind === "whisper" && msg.to
    ? { action: "send_whisper", username: msg.to, text: msg.text, channel_id: channelId }
    : { action: "send_message", text: msg.text, channel_id: channelId };

export function createInstalls(o: InstallsOptions) {
  const { store, oauth, config, log, metrics } = o;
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

  const refreshing = new Map<number, Promise<string>>();
  /** Goes up every time everything is stopped, so a start that was waiting on something knows not to go ahead. */
  let epoch = 0;
  /** A channel's access token. A running gateway owns its install's refreshes; without one, refresh here (once at a time). */
  async function token(channelId: string, force: boolean): Promise<string> {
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
    for (const i of rows) {
      stopGateway(gateways.get(i.id));
      gateways.delete(i.id);
      store.installs.remove(i.id);
    }
    byChannel.delete(channelId);
    uninstallAsked.delete(channelId);
    log.info("install.removed", `install removed: ${why}`, { channel: channelId, installs: rows.map((i) => i.id).join(",") });
    o.onClosed(channelId);
    o.onGone(channelId);
  }

  // Joystick says "This bot has not been installed" when the streamer removed the bot and the `uninstalled` event was
  // missed (the bot was down). That wording isn't documented, so it only prompts a question: Joystick's token
  // introspection is, and the install is removed only if it says the tokens are dead.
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
            log.error("install.start_failed", "couldn't start an install's connection after its token refresh", { install: install.id }, e);
          }
        });
      return;
    }
    stopGateway(gateways.get(install.id));
    const gw: Gateway = new Gateway({
      install,
      oauth,
      saveTokens: (id, tokens, stored) => store.installs.rotate(id, tokens, stored),
      tag: o.tag,
      log,
      onConnected: () => outboxes.get(gw)?.resume(),
      onEvent: (ev) => {
        // Joystick sends every channel's events to every one of the bot's connections. Each connection handles only its
        // own channel's, so a message isn't handled once per install, and a channel's replies and whispers always use
        // that channel's own token (never another streamer's).
        if (!ownsEvent(install.channelId, ev)) return;
        if (!install.channelId && ev?.channel_id) byChannel.set(String(ev.channel_id), gw); // token didn't say: learn it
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
        log.info("install.revoked", "access revoked; tokens deleted", { install: install.id, channel: install.channelId ?? undefined });
        if (install.channelId && !store.installs.byChannel(install.channelId)) o.onGone(install.channelId);
      },
      onScope: (scope) => install.channelId && store.channels.setScope(install.channelId, scope),
      onError: () => (metrics.refusedAction(), o.onRefused?.()),
      onDisconnected: (code) => metrics.disconnect(code),
      onRefresh: (result) => metrics.tokenRefresh(result),
    });
    gateways.set(install.id, gw);
    outboxes.set(gw, new Outbox((channelId, msg) => gw.action(asAction(channelId, msg)), config.sendIntervalMs, config.sendQueueMax, log.child({ install: install.id }), metrics.dropped));
    if (install.channelId) {
      byChannel.set(install.channelId, gw);
      const scope = tokenScope(install.accessToken);
      if (scope) store.channels.setScope(install.channelId, scope);
      o.onStarted?.(install.channelId);
    }
    gw.start();
  }

  return {
    start,
    remove,
    confirmUninstalled,
    token,
    /** Queues a chat message or whisper for the channel. False when the channel has no connection. */
    send(channelId: string, msg: Outgoing): boolean {
      const gw = byChannel.get(channelId);
      if (!gw) return false;
      outboxes.get(gw)?.enqueue(channelId, msg);
      return true;
    },
    /** Sends a gateway action for the channel now. False when it couldn't be sent. */
    action: (channelId: string, data: Record<string, unknown>) => byChannel.get(channelId)?.action(data) ?? false,
    /** Ends the install at Joystick, then removes it here. False if the channel has none. */
    async uninstall(channelId: string) {
      const install = store.installs.byChannel(channelId);
      if (!install) return false;
      try {
        await oauth.revoke(install.refreshToken);
      } catch (e) {
        // The tokens are deleted here either way: without them the bot can't act for the channel again.
        log.warn("install.revoke_failed", "couldn't end the install at Joystick", { channel: channelId }, e);
      }
      remove(channelId, "uninstalled by the bot");
      return true;
    },
    /** Channels with a connection right now. */
    channels: () => [...byChannel.keys()],
    get size() {
      return gateways.size;
    },
    get connected() {
      let n = 0;
      for (const gw of gateways.values()) if (gw.connected) n++;
      return n;
    },
    /** Messages still queued to go out, over every connection. */
    get waiting() {
      let n = 0;
      for (const box of outboxes.values()) n += box.waiting;
      return n;
    },
    stopAll() {
      epoch++;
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

/** Whether an event from a connection belongs to that connection's own channel (or the channel isn't known yet). */
export function ownsEvent(installChannel: string | null | undefined, ev: { channel_id?: unknown } | null | undefined): boolean {
  if (!installChannel || ev?.channel_id == null) return true;
  return String(ev.channel_id) === installChannel;
}
