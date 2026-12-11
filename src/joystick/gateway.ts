// The connection to Joystick's gateway (the ActionCable protocol over a WebSocket): subscribe, receive events, send
// actions, reconnect when it drops, and keep the install's token fresh. Pacing what is sent is the caller's job.
import { createLogger, sdkLogs, type Logger, type SdkLogs } from "../telemetry/log";
import { TokenError, tokenScope, type OAuth, type Tokens } from "./oauth";

// ActionCable matches subscriptions by this exact string, so sends must reuse it.
const IDENTIFIER = JSON.stringify({ channel: "GatewayChannel", event_version: "v2" });
/**
 * Joystick's gateway pings every 3 seconds. A socket that hears nothing for this long is dead even if it never closed
 * (a router reboot or NAT timeout leaves it half-open, and nothing would ever notice).
 */
export const STALE_MS = 30_000;

/** The gateway's timings. `createBot` passes the bot's tuning; these are the defaults. */
export type GatewayTimes = {
  /** No message for this long means the connection is dead. */
  staleMs: number;
  /** How often the connection checks whether it has gone stale and saves tokens that couldn't be saved. */
  watchdogMs: number;
  /** How often the tokens are checked for being due a refresh. */
  freshCheckMs: number;
  /** Tokens are refreshed this long before they expire. */
  refreshEarlyMs: number;
  /** After a failed refresh the next waits this long, doubling with every failure in a row... */
  refreshRetryMs: number;
  /** ...up to this. */
  refreshRetryMaxMs: number;
  /** While a refresh token stands refused, how often Joystick is asked whether the access token still works. */
  accessCheckMs: number;
  /** Reconnect waits start here, doubling... */
  reconnectBaseMs: number;
  /** ...up to this. */
  reconnectMaxMs: number;
};
export const DEFAULT_GATEWAY_TIMES: Readonly<GatewayTimes> = Object.freeze({
  staleMs: STALE_MS,
  watchdogMs: 5_000,
  freshCheckMs: 3_600_000,
  refreshEarlyMs: 24 * 3_600_000,
  refreshRetryMs: 15_000,
  refreshRetryMaxMs: 5 * 60_000,
  accessCheckMs: 30_000,
  reconnectBaseMs: 1000,
  reconnectMaxMs: 30_000,
});

/** The install a connection acts for. `id` only names it in logs and in `saveTokens`. */
export type GatewayInstall = Tokens & { id: number; channelId: string | null };

export type GatewayOptions = {
  install: GatewayInstall;
  oauth: OAuth;
  /**
   * Stores the install's new tokens after a refresh, before the new token is used. `usedRefreshToken` is the one the
   * refresh spent: store the new tokens only if that is still what's stored, so a reinstall's newer tokens are never
   * overwritten. Return false when nothing was stored for that reason. May throw; the gateway keeps the tokens in memory
   * and tries again.
   */
  saveTokens: (installId: number, tokens: Tokens, storedRefreshToken: string) => boolean | void;
  tag: string;
  /** The bot's logger; the gateway adds `install=<id>` to every line. Defaults to one named after `tag`. */
  log?: Logger;
  onEvent: (ev: any) => void;
  onRevoked: () => void;
  onScope?: (scope: string | null) => void;
  /** Joystick refused an action on this connection (already logged; for counting). */
  onError?: () => void;
  /** The subscription was confirmed: actions can be sent now. */
  onConnected?: () => void;
  /** The socket closed with this code (4000 is this client's own reconnect after a token refresh). */
  onDisconnected?: (code: number) => void;
  /** A token refresh finished: "ok", "revoked" (Joystick refused the grant) or "failed" (anything else). */
  onRefresh?: (result: "ok" | "revoked" | "failed") => void;
  /**
   * False: keep the install's tokens fresh but open no connection until `openSocket` is called (another install's
   * connection is carrying the bot's events). Default true.
   */
  socket?: boolean;
  /**
   * Joystick closed the connection as unauthorized and a new token couldn't be had right now (the install is not
   * known to be revoked). The connection keeps retrying unless the owner calls `closeSocket`.
   */
  onUnauthorized?: () => void;
  /** Timings; any left out are the defaults. */
  times?: Partial<GatewayTimes>;
  /** Joystick's gateway address (the bot's config). */
  url?: string;
};

/** Kept for callers that read the defaults by name. */
export const REFRESH_RETRY_MS = DEFAULT_GATEWAY_TIMES.refreshRetryMs;
export const REFRESH_RETRY_MAX_MS = DEFAULT_GATEWAY_TIMES.refreshRetryMaxMs;
/** Not an answer from Joystick: this side is holding back (a refresh failed a moment ago, or isn't safe to make yet). */
export class RefreshHeld extends Error {}

export class Gateway {
  private ws?: WebSocket;
  /** True once Joystick confirms the subscription on the current socket; sends wait until then. */
  private subscribed = false;
  private retries = 0;
  private stopped = false;
  private started = false;
  /** Whether this install should hold a connection at all (see `socket` in the options). */
  private wantSocket: boolean;
  private timer?: ReturnType<typeof setInterval>;
  private install: GatewayInstall;
  private refreshing?: Promise<void>;
  private log: Logger;
  private logs: SdkLogs;
  /** When the current socket's subscription was confirmed (0 while not connected), for the disconnect log line. */
  private connectedAt = 0;
  /** When the current socket last heard anything from Joystick (pings included), or was opened. */
  private lastHeard = 0;
  private watchdog?: ReturnType<typeof setInterval>;
  /** The reconnect that is waiting out its backoff, if any. Only ever one. */
  private reconnect?: ReturnType<typeof setTimeout>;
  /** The refresh token the store holds, as far as this gateway knows: what a save must find there to replace it. */
  private stored: string;
  /** Refreshed tokens that couldn't be stored yet (the disk was full, the database busy). Always the newest. */
  private unsaved?: Tokens;
  /**
   * Joystick refused this install's refresh token. It is not presented again: presenting a dead token over and over
   * helps nobody, and the access token decides from here whether the install is still alive.
   */
  private refreshRejected = false;
  /**
   * The last refresh ended without an answer. Joystick may have completed it, so before the same refresh token is
   * presented again it is asked whether that token is still good: presenting a spent one revokes the whole install.
   */
  private refreshUncertain = false;
  /** After a failed refresh, none is tried before this time: a growing wait, so a failing Joystick isn't hammered. */
  private refreshRetryAt = 0;
  private refreshFailures = 0;
  private heldSaid = false;
  /** When Joystick was last asked whether the access token works (so it isn't asked again on every call). */
  private accessAskedAt = 0;
  /** One failed refresh is dealt with once, however many callers were waiting on it. */
  private handled = new WeakMap<object, Promise<boolean>>();

  /** Calls one of the owner's callbacks. A callback that throws is logged; it never breaks the connection's own work. */
  private tell(what: string, fn: () => void) {
    try {
      fn();
    } catch (e) {
      this.logs.gateway.error("callback_failed", `the ${what} callback failed`, {}, e);
    }
  }

  private readonly t: GatewayTimes;
  constructor(private o: GatewayOptions) {
    this.install = o.install;
    this.wantSocket = o.socket !== false;
    this.stored = o.install.refreshToken;
    this.log = (o.log ?? createLogger(o.tag)).child({ install: o.install.id });
    this.logs = sdkLogs(this.log);
    this.t = { ...DEFAULT_GATEWAY_TIMES, ...o.times };
  }

  /** Subscribed to Joystick's gateway right now (for the heartbeat log line). */
  get connected() {
    return this.subscribed && this.ws?.readyState === WebSocket.OPEN;
  }

  /** Opens this install's connection (it had none, or `closeSocket` took it away). Its tokens were kept fresh meanwhile. */
  openSocket() {
    this.wantSocket = true;
    if (this.started && !this.stopped && !this.ws && !this.reconnect) this.connect();
  }

  /** Closes this install's connection and stops reconnecting it. Its tokens are still kept fresh. */
  closeSocket() {
    this.wantSocket = false;
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    const ws = this.ws;
    this.ws = undefined;
    this.subscribed = false;
    this.connectedAt = 0;
    if (!ws) return;
    ws.onmessage = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {}
  }

  start() {
    this.started = true;
    // Nothing in these callbacks may reject unhandled: that would end the process.
    const unexpected = (e: unknown) => this.logs.gateway.error("cleanup_failed", "gateway housekeeping failed", {}, e);
    this.timer = setInterval(
      () =>
        void this.ensureFresh()
          .catch((e) => this.refreshFailed(e))
          .catch(unexpected),
      this.t.freshCheckMs,
    );
    this.watchdog = setInterval(() => {
      try {
        this.checkStale();
        this.saveUnsaved();
      } catch (e) {
        unexpected(e);
      }
    }, this.t.watchdogMs);
    void this.ensureFresh()
      .then(() => this.connect())
      .catch(async (e) => {
        if (!(await this.refreshFailed(e))) this.connect();
      })
      .catch((e) => {
        // Whatever went wrong, a started gateway is never left with no socket and nothing scheduled.
        unexpected(e);
        this.scheduleReconnect(1000);
      });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.watchdog);
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.ws?.close();
    // The watchdog that would have retried a failed save is gone: one last try now.
    try {
      this.saveUnsaved();
    } catch {}
  }

  /**
   * Settles when this gateway has nothing left to store: a refresh that was in flight has been answered and its tokens
   * saved. A stopping bot waits for this before it closes the database.
   */
  async settled(): Promise<void> {
    try {
      await this.refreshing;
    } catch {
      // A failed refresh changed nothing.
    }
    try {
      this.saveUnsaved();
    } catch {}
  }

  /** A current access token for REST calls, refreshed first if it's close to expiry (or `force`d after a 401). */
  async token(force = false): Promise<string> {
    try {
      await this.ensureFresh(force);
    } catch (e) {
      // Decides, by asking Joystick, whether this is a revoked install, and removes it if so.
      const revoked = await this.refreshFailed(e).catch(() => false);
      // Asked for because Joystick refused the token (a 401): there is no working token to hand back. Asked for only
      // because the token is due: the one there still works for now.
      if (force || revoked) throw e;
    }
    return this.install.accessToken;
  }

  /**
   * A refresh failed. Returns true if the install turned out to be revoked and the gateway has stopped.
   *
   * An install is only ever removed when Joystick has refused its refresh token AND says, when asked, that its access
   * token is dead. A refused refresh token alone can be a lost token (a crash right after a refresh, a restored
   * backup); a 401 or a 4401 alone can be Joystick having a bad minute. Removing an install hides a channel's data and
   * kills its control link, so it takes both.
   */
  private refreshFailed(e: unknown, refusedByGateway = false): Promise<boolean> {
    if (!e || typeof e !== "object") return this.handleRefreshFailure(e, refusedByGateway);
    let outcome = this.handled.get(e);
    if (!outcome) this.handled.set(e, (outcome = this.handleRefreshFailure(e, refusedByGateway)));
    return outcome;
  }
  private async handleRefreshFailure(e: unknown, refusedByGateway: boolean): Promise<boolean> {
    // A gateway stopped meanwhile (e.g. replaced by a reinstall) must not revoke or touch the new install.
    if (this.stopped) return true;
    // Nothing was asked of Joystick: this side is waiting before it tries again. Already said when the wait began.
    if (e instanceof RefreshHeld) return false;
    if (!(e instanceof TokenError && e.isRevoked)) {
      // Joystick may have completed the refresh without the answer arriving (a timeout, a dropped connection, a 5xx).
      // The token just presented may then be spent, so it must not simply be presented again.
      if (!(e instanceof TokenError) || e.status >= 500) this.refreshUncertain = true;
      const wait = Math.min(this.t.refreshRetryMaxMs, this.t.refreshRetryMs * 2 ** this.refreshFailures++);
      this.refreshRetryAt = Date.now() + wait;
      this.tell("onRefresh", () => this.o.onRefresh?.("failed"));
      this.logs.gateway.error("token_refresh_failed", "token refresh failed", { retry_in_s: Math.round(wait / 1000) }, e);
      return false;
    }
    const first = !this.refreshRejected;
    this.refreshRejected = true;
    if (!first && !refusedByGateway && Date.now() - this.accessAskedAt < this.t.accessCheckMs) {
      // Joystick was asked a moment ago whether the access token works. It isn't asked again on every failed REST
      // call, whatever it said or failed to say. (A socket closed as unauthorized always asks: those come one
      // reconnect apart.)
      this.tell("onRefresh", () => this.o.onRefresh?.("failed"));
      return false;
    }
    let accessTokenWorks: boolean | null = null;
    this.accessAskedAt = Date.now();
    try {
      accessTokenWorks = (await this.o.oauth.introspect(this.install.accessToken)).active;
    } catch {
      // Couldn't ask: not known either way.
    }
    if (this.stopped) return true;
    if (accessTokenWorks === false) {
      try {
        this.o.onRevoked();
      } catch (err) {
        // The install couldn't be removed (the database was busy). Nothing is half-done: this gateway carries on, and
        // the next time Joystick refuses its token the removal is tried again.
        this.tell("onRefresh", () => this.o.onRefresh?.("failed"));
        this.logs.gateway.error("revoke_failed", "the install is revoked but couldn't be removed; it will be tried again", {}, err);
        return false;
      }
      this.tell("onRefresh", () => this.o.onRefresh?.("revoked"));
      this.stop();
      return true;
    }
    this.tell("onRefresh", () => this.o.onRefresh?.("failed"));
    if (first)
      this.logs.gateway.error(
        "refresh_token_refused",
        accessTokenWorks
          ? "Joystick rejected the refresh token but the access token still works: the install will stop working when that expires, and the streamer will have to install the bot again"
          : "Joystick rejected the refresh token, and couldn't be asked whether the install is still valid: keeping it until Joystick says its access token is dead",
        { access_token_expires_in_s: Math.round((this.install.expiresAt - Date.now()) / 1000) },
      );
    return false;
  }

  /**
   * Stores refreshed tokens, replacing what this gateway last knew to be stored. If storing throws, the tokens stay
   * in memory, the failure is logged once, and it is tried again (every 5 seconds, when stopping, and before a bot
   * closes its database). Whatever happens in between, it is always the newest tokens that get stored, against the
   * token the store really holds.
   */
  private save(tokens: Tokens) {
    let written: boolean | void;
    try {
      written = this.o.saveTokens(this.install.id, tokens, this.stored);
    } catch (e) {
      if (!this.unsaved) this.logs.gateway.error("token_save_failed", "couldn't store the refreshed tokens: they are kept in memory and storing is retried; if the bot stops before it succeeds, this install is lost", {}, e);
      this.unsaved = tokens;
      return;
    }
    const retried = !!this.unsaved;
    this.unsaved = undefined;
    if (written === false) {
      // The store holds some other refresh token than the one this gateway replaced. After a reinstall that is right
      // (this gateway was stopped and the newer tokens must stay). Otherwise something else changed the row.
      if (!this.stopped) this.logs.gateway.error("token_save_refused", "the stored tokens are not the ones this connection last saved: the refreshed tokens were NOT stored");
      return;
    }
    this.stored = tokens.refreshToken;
    if (retried) this.logs.gateway.info("token_save_recovered", "refreshed tokens stored after an earlier failure");
  }
  private saveUnsaved() {
    if (this.unsaved) this.save(this.unsaved);
  }

  /**
   * Sends one gateway action (`{ action: "send_message", channel_id, … }`) now. Returns false when the socket isn't
   * ready. Joystick doesn't acknowledge actions: a refusal comes back later as an error frame (logged as
   * `gateway.error`).
   */
  action(data: Record<string, unknown>): boolean {
    if (!this.subscribed || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ command: "message", identifier: IDENTIFIER, data: JSON.stringify(data) }));
    return true;
  }

  /** Refreshes the token when due. Concurrent callers share one refresh, so a refresh token is never used twice. */
  private ensureFresh(force = false): Promise<void> {
    if (!force && this.install.expiresAt - Date.now() > this.t.refreshEarlyMs) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    // A stopped connection starts no refresh: nothing would be left to store its answer (the database may be closed).
    // A token that is merely due is still handed out as it is.
    if (this.stopped) return force ? Promise.reject(new RefreshHeld("the connection was stopped")) : Promise.resolve();
    if (this.refreshRejected) {
      // Never presented again. Asked for because the token is merely due: carry on with the one there is. Asked for
      // because Joystick refused the access token: there is nothing to refresh with; the caller decides what that
      // means (through `refreshFailed`, which asks Joystick).
      return force ? Promise.reject(new TokenError(400, '{"error":"invalid_grant"}')) : Promise.resolve();
    }
    // A refresh failed a moment ago: not again yet. A token that is merely due is used as it is meanwhile.
    if (Date.now() < this.refreshRetryAt) return force ? Promise.reject(new RefreshHeld("a token refresh failed a moment ago; it is not tried again yet")) : Promise.resolve();
    this.refreshing = this.refreshNow().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refreshNow() {
    if (this.refreshUncertain) {
      // Anything but a clear "active" for the refresh token (inactive, an error answer, no answer) is "not vouched
      // for", and leads to the second question; it is never taken as a refusal of the token.
      const vouchedFor = await this.o.oauth.introspect(this.install.refreshToken).then(
        (t) => t.active,
        () => false,
      );
      if (!vouchedFor) {
        // Joystick doesn't vouch for the refresh token. The refresh may have gone through with its answer lost; or
        // Joystick may simply not answer this question for refresh tokens (its docs only show it for access tokens).
        // So it is no proof of anything, and never by itself a reason to give the install up. While the access token
        // still works, wait: presenting a spent refresh token would revoke that too.
        // An access token past its own expiry needs no asking. Otherwise, if Joystick can't or won't say, this fails
        // as an ordinary error (tried again after a wait): never as the token endpoint's refusal, whatever the
        // introspection endpoint answered.
        let accessTokenWorks = false;
        if (Date.now() < this.install.expiresAt) {
          try {
            accessTokenWorks = (await this.o.oauth.introspect(this.install.accessToken)).active;
          } catch (e) {
            throw new Error("couldn't ask Joystick whether the access token still works; the refresh token is not presented meanwhile", { cause: e });
          }
        }
        if (accessTokenWorks) {
          this.accessAskedAt = Date.now();
          this.refreshRetryAt = Date.now() + this.t.refreshRetryMaxMs;
          if (!this.heldSaid)
            this.logs.gateway.warn("token_refresh_refused", "an earlier token refresh got no answer and Joystick doesn't confirm the refresh token is unused: it is not presented again while the access token still works", {
              access_token_expires_in_s: Math.round((this.install.expiresAt - Date.now()) / 1000),
            });
          this.heldSaid = true;
          throw new RefreshHeld("waiting to present a refresh token that may already be used");
        }
        // The access token is dead: there is nothing left to lose, and Joystick's own answer to the refresh decides.
      }
      this.refreshUncertain = false;
    }
    // Stopped while Joystick was being asked: nothing is presented now, since nothing may be left to store the answer.
    if (this.stopped) throw new RefreshHeld("the connection was stopped");
    const t = await this.o.oauth.refresh(this.install.refreshToken);
    this.refreshFailures = 0;
    this.refreshRetryAt = 0;
    this.heldSaid = false;
    const tokens = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    // Joystick has retired the token just presented: these are the only tokens that work now. They are kept and
    // stored even if this connection was stopped while Joystick was answering (a shutdown, a reinstall); `saveTokens`
    // leaves a reinstall's newer tokens alone.
    this.install = { ...this.install, ...tokens };
    this.save(tokens);
    if (this.stopped) return;
    const scope = t.scope ?? tokenScope(t.accessToken);
    if (scope) this.tell("onScope", () => this.o.onScope?.(scope));
    this.logs.gateway.info("token_refreshed", "token refreshed");
    this.tell("onRefresh", () => this.o.onRefresh?.("ok"));
    // Reconnect so the socket uses the new token.
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.close(4000, "token refreshed");
  }

  private connect() {
    if (this.stopped || !this.wantSocket) return;
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    // Never two sockets for one install: whatever is left of the last one is let go first.
    const previous = this.ws;
    if (previous) {
      previous.onmessage = null;
      previous.onclose = null;
      try {
        previous.close();
      } catch {}
    }
    const ws = new WebSocket(`${this.o.url ?? "wss://api.joystick.tv/cable"}?token=${encodeURIComponent(this.install.accessToken)}`, [
      "actioncable-v1-json",
    ]);
    this.ws = ws;
    this.subscribed = false;
    this.lastHeard = Date.now();

    ws.onmessage = (e) => {
      if (this.ws === ws) this.lastHeard = Date.now();
      let msg: any;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      switch (msg.type) {
        case "ping":
          return;
        case "welcome":
          ws.send(JSON.stringify({ command: "subscribe", identifier: IDENTIFIER }));
          return;
        case "confirm_subscription":
          this.retries = 0;
          this.subscribed = true;
          this.tell("onConnected", () => this.o.onConnected?.());
          this.connectedAt = Date.now();
          this.logs.gateway.info("connected", "connected to Joystick gateway");
          return;
        case "reject_subscription":
          // Without a subscription this socket would hear pings and nothing else, and look alive for ever.
          this.logs.gateway.error("subscription_refused", "subscription rejected; reconnecting");
          return this.drop(ws, 4002, "subscription rejected");
        case "disconnect":
          this.logs.gateway.warn("disconnect_received", "server disconnect", { reason: String(msg.reason ?? ""), reconnect: msg.reconnect });
          return;
      }
      // Joystick answers a refused action (missing permission, bad target) with an error frame. Its docs don't say
      // whether that arrives bare or wrapped like an event, so both are read. Events always have a `type`.
      const refused = msg.error ?? (msg.message && typeof msg.message === "object" && !msg.message.type && !msg.message.event ? msg.message.error : undefined);
      if (refused !== undefined) {
        this.tell("onError", () => this.o.onError?.());
        return this.logs.gateway.error("action_refused", "Joystick refused an action", { detail: (typeof refused === "string" ? refused : JSON.stringify(refused)).slice(0, 300) });
      }
      if (msg.message) {
        try {
          this.o.onEvent(msg.message);
        } catch (err) {
          this.logs.gateway.error("delivery_failed", "event handler failed", { type: String(msg.message?.type ?? msg.message?.event ?? "") }, err);
        }
      }
    };

    ws.onclose = (e) => {
      // Only the current socket's close counts, and only once: a socket that was replaced, or whose close was already
      // handled, must not schedule a second reconnect.
      if (this.ws !== ws) return;
      this.ws = undefined;
      const connectedFor = this.connectedAt ? Math.round((Date.now() - this.connectedAt) / 1000) : undefined;
      this.subscribed = false;
      this.connectedAt = 0;
      if (this.stopped) return;
      void this.closed(e.code, e.reason, connectedFor).catch((err) => {
        // Whatever went wrong deciding what to do about the close, the gateway must not be left with no socket and no
        // reconnect waiting.
        this.logs.gateway.error("close_failed", "handling a closed socket failed; reconnecting", {}, err);
        this.scheduleReconnect(Math.min(this.t.reconnectMaxMs, this.t.reconnectBaseMs * 2 ** this.retries++));
      });
    };

    ws.onerror = () => {}; // onclose handles reconnects
  }

  /** What to do about a socket that closed: refresh the token if Joystick refused it, then reconnect after a wait. */
  private async closed(code: number, reason: string, connectedFor: number | undefined) {
    this.tell("onDisconnected", () => this.o.onDisconnected?.(code));
    if (code === 4401) {
      this.logs.gateway.warn("auth_refused", "unauthorized, refreshing token", { code });
      try {
        await this.ensureFresh(true);
      } catch (err) {
        // Revoked (Joystick confirmed it): tokens deleted, stop for good. Otherwise reconnect and try again.
        if (await this.refreshFailed(err, true)) return;
        this.tell("onUnauthorized", () => this.o.onUnauthorized?.());
      }
      if (this.stopped || !this.wantSocket) return;
    }
    const delay = code === 4000 ? 0 : Math.min(this.t.reconnectMaxMs, this.t.reconnectBaseMs * 2 ** this.retries++);
    // 4000 is this client's own close after a token refresh; anything else is an unplanned disconnect.
    const fields = { code, reason: reason || undefined, connected_s: connectedFor, reconnect_ms: delay, retries: this.retries };
    if (code === 4000) this.logs.gateway.info("disconnected", `socket closed (${code}); reconnecting in ${delay}ms`, fields);
    else this.logs.gateway.warn("disconnected", `socket closed (${code}); reconnecting in ${delay}ms`, fields);
    this.scheduleReconnect(delay);
  }

  private scheduleReconnect(delay: number) {
    if (this.stopped || !this.wantSocket) return;
    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(() => this.connect(), delay);
  }

  /**
   * A socket (connecting or open) that has gone quiet is dropped and replaced, through the usual reconnect backoff.
   * Runs every 5 seconds; public so tests can run it on a fake clock.
   */
  checkStale() {
    const ws = this.ws;
    if (this.stopped || !ws || Date.now() - this.lastHeard < this.t.staleMs) return;
    this.logs.gateway.warn("connection_timed_out", `nothing from Joystick for ${Math.round((Date.now() - this.lastHeard) / 1000)}s; reconnecting`, {
      subscribed: this.subscribed,
    });
    this.drop(ws, 4001, "stale");
  }

  /** Lets go of a socket that may never report its own close, and reconnects as if it had closed with `code`. */
  private drop(ws: WebSocket, code: number, reason: string) {
    const onclose = ws.onclose;
    ws.onmessage = null;
    ws.onclose = null;
    try {
      ws.close(code, reason);
    } catch {}
    onclose?.call(ws, { code, reason } as CloseEvent);
  }
}
