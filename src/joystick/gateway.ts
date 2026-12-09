// The connection to Joystick's gateway (the ActionCable protocol over a WebSocket): subscribe, receive events, send
// actions, reconnect when it drops, and keep the install's token fresh. Pacing what is sent is the caller's job.
import { createLogger, type Logger } from "../telemetry/log";
import { REFRESH_EARLY_MS, TokenError, tokenScope, type OAuth, type Tokens } from "./oauth";

// ActionCable matches subscriptions by this exact string, so sends must reuse it.
const IDENTIFIER = JSON.stringify({ channel: "GatewayChannel", event_version: "v2" });
/**
 * Joystick's gateway pings every 3 seconds. A socket that hears nothing for this long is dead even if it never closed
 * (a router reboot or NAT timeout leaves it half-open, and nothing would ever notice).
 */
export const STALE_MS = 30_000;

/** The install a connection acts for. `id` only names it in logs and in `saveTokens`. */
export type GatewayInstall = Tokens & { id: number; channelId: string | null };

export type GatewayOptions = {
  install: GatewayInstall;
  oauth: OAuth;
  /** Stores the install's new tokens after a refresh. Called before the new token is used. */
  saveTokens: (installId: number, tokens: Tokens) => void;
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
};

export class Gateway {
  private ws?: WebSocket;
  /** True once Joystick confirms the subscription on the current socket; sends wait until then. */
  private subscribed = false;
  private retries = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private install: GatewayInstall;
  private refreshing?: Promise<void>;
  private log: Logger;
  /** When the current socket's subscription was confirmed (0 while not connected), for the disconnect log line. */
  private connectedAt = 0;
  /** When the current socket last heard anything from Joystick (pings included), or was opened. */
  private lastHeard = 0;
  private watchdog?: ReturnType<typeof setInterval>;

  constructor(private o: GatewayOptions) {
    this.install = o.install;
    this.log = (o.log ?? createLogger(o.tag)).child({ install: o.install.id });
  }

  /** Subscribed to Joystick's gateway right now (for the heartbeat log line). */
  get connected() {
    return this.subscribed && this.ws?.readyState === WebSocket.OPEN;
  }

  start() {
    this.timer = setInterval(() => this.ensureFresh().catch((e) => this.refreshFailed(e)), 60 * 60 * 1000);
    this.watchdog = setInterval(() => this.checkStale(), 5_000);
    this.ensureFresh()
      .then(() => this.connect())
      .catch((e) => {
        if (!this.refreshFailed(e)) this.connect();
      });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.watchdog);
    this.ws?.close();
  }

  /** A current access token for REST calls, refreshed first if it's close to expiry (or `force`d after a 401). */
  async token(force = false): Promise<string> {
    await this.ensureFresh(force);
    return this.install.accessToken;
  }

  /** Returns true if the install was revoked and the gateway has stopped. */
  private refreshFailed(e: unknown): boolean {
    // A gateway stopped meanwhile (e.g. replaced by a reinstall) must not revoke or touch the new install.
    if (this.stopped) return true;
    if (e instanceof TokenError && e.isRevoked) {
      this.o.onRefresh?.("revoked");
      this.stop();
      this.o.onRevoked();
      return true;
    }
    this.o.onRefresh?.("failed");
    this.log.error("gateway.token_refresh_failed", "token refresh failed", {}, e);
    return false;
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
    if (!force && this.install.expiresAt - Date.now() > REFRESH_EARLY_MS) return Promise.resolve();
    this.refreshing ??= this.refreshNow().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refreshNow() {
    const t = await this.o.oauth.refresh(this.install.refreshToken);
    if (this.stopped) return; // replaced meanwhile: the new gateway owns the install's tokens now
    const tokens = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    this.o.saveTokens(this.install.id, tokens);
    this.install = { ...this.install, ...tokens };
    const scope = t.scope ?? tokenScope(t.accessToken);
    if (scope) this.o.onScope?.(scope);
    this.log.info("gateway.token_refreshed", "token refreshed");
    this.o.onRefresh?.("ok");
    // Reconnect so the socket uses the new token.
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.close(4000, "token refreshed");
  }

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(`wss://api.joystick.tv/cable?token=${encodeURIComponent(this.install.accessToken)}`, [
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
          this.o.onConnected?.();
          this.connectedAt = Date.now();
          this.log.info("gateway.connected", "connected to Joystick gateway");
          return;
        case "reject_subscription":
          this.log.error("gateway.subscription_rejected", "subscription rejected");
          return;
        case "disconnect":
          this.log.warn("gateway.server_disconnect", "server disconnect", { reason: String(msg.reason ?? ""), reconnect: msg.reconnect });
          return;
      }
      // Joystick answers a refused action (missing permission, bad target) with an error frame. Its docs don't say
      // whether that arrives bare or wrapped like an event, so both are read. Events always have a `type`.
      const refused = msg.error ?? (msg.message && typeof msg.message === "object" && !msg.message.type && !msg.message.event ? msg.message.error : undefined);
      if (refused !== undefined) {
        this.o.onError?.();
        return this.log.error("gateway.error", "Joystick refused an action", { detail: (typeof refused === "string" ? refused : JSON.stringify(refused)).slice(0, 300) });
      }
      if (msg.message) {
        try {
          this.o.onEvent(msg.message);
        } catch (err) {
          this.log.error("gateway.handler_failed", "event handler failed", { type: String(msg.message?.type ?? msg.message?.event ?? "") }, err);
        }
      }
    };

    ws.onclose = async (e) => {
      const connectedFor = this.ws === ws && this.connectedAt ? Math.round((Date.now() - this.connectedAt) / 1000) : undefined;
      if (this.ws === ws) {
        this.subscribed = false;
        this.connectedAt = 0;
      }
      if (this.stopped) return;
      this.o.onDisconnected?.(e.code);
      if (e.code === 4401) {
        this.log.warn("gateway.unauthorized", "unauthorized, refreshing token", { code: e.code });
        try {
          await this.ensureFresh(true);
        } catch (err) {
          if (this.refreshFailed(err)) return; // revoked: tokens deleted, stop for good
        }
      }
      const delay = e.code === 4000 ? 0 : Math.min(30_000, 1000 * 2 ** this.retries++);
      // 4000 is this client's own close after a token refresh; anything else is an unplanned disconnect.
      const fields = { code: e.code, reason: e.reason || undefined, connected_s: connectedFor, reconnect_ms: delay, retries: this.retries };
      if (e.code === 4000) this.log.info("gateway.disconnected", `socket closed (${e.code}); reconnecting in ${delay}ms`, fields);
      else this.log.warn("gateway.disconnected", `socket closed (${e.code}); reconnecting in ${delay}ms`, fields);
      setTimeout(() => this.connect(), delay);
    };

    ws.onerror = () => {}; // onclose handles reconnects
  }

  /**
   * A socket (connecting or open) that has gone quiet is dropped and replaced, through the usual reconnect backoff.
   * Runs every 5 seconds; public so tests can run it on a fake clock.
   */
  checkStale() {
    const ws = this.ws;
    if (this.stopped || !ws || Date.now() - this.lastHeard < STALE_MS) return;
    this.log.warn("gateway.stale", `nothing from Joystick for ${Math.round((Date.now() - this.lastHeard) / 1000)}s; reconnecting`, {
      subscribed: this.subscribed,
    });
    // A half-open socket may never report its close: detach it, then reconnect as if it had closed.
    const onclose = ws.onclose;
    ws.onmessage = null;
    ws.onclose = null;
    try {
      ws.close(4001, "stale");
    } catch {}
    onclose?.call(ws, { code: 4001, reason: "stale" } as CloseEvent);
    if (this.ws === ws) this.ws = undefined;
  }
}
