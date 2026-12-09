import type { BotConfig } from "../runtime/config";
import { createLogger, type Logger } from "../telemetry/log";
import { Outbox, type Outgoing } from "../runtime/outbox";
import { tokenScope, type Install, type Store, type Tokens } from "../storage/store";

const API = "https://api.joystick.tv";
// ActionCable matches subscriptions by this exact string, so sends must reuse it.
const IDENTIFIER = JSON.stringify({ channel: "GatewayChannel", event_version: "v2" });
export const REFRESH_EARLY_MS = 24 * 60 * 60 * 1000; // refresh a day before expiry
/**
 * Joystick's gateway (ActionCable) pings every 3 seconds. A socket that hears nothing for this long is dead even if
 * it never closed (a router reboot or NAT timeout leaves it half-open, and nothing would ever notice).
 */
export const STALE_MS = 30_000;

/** The subset of `fetch` the SDK uses, so tests can pass a fake. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

// ---------- OAuth ----------

export type OAuth = ReturnType<typeof createOAuth>;
export type TokenResult = Tokens & { scope: string | null };

export class TokenError extends Error {
  /** The OAuth `error` code from the response body, e.g. "invalid_grant" or "invalid_client", if there was one. */
  readonly code: string | null;
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Token request failed: ${status} ${body}`);
    let code: unknown = null;
    try {
      code = JSON.parse(body)?.error;
    } catch {}
    this.code = typeof code === "string" ? code : null;
  }
  /**
   * Joystick refused this install's grant itself (revoked, expired or reused refresh token). Only `invalid_grant`
   * counts: a 401 `invalid_client` means the bot's own client id or secret is wrong (a configuration mistake), and
   * must never wipe installs.
   */
  get isRevoked() {
    return (this.status === 400 || this.status === 401) && this.code === "invalid_grant";
  }
}

/** What Joystick's token introspection says (RFC 7662). A revoked, expired or unknown token is just `{ active: false }`. */
export type TokenInfo = { active: boolean; client_id?: string; username?: string; exp?: number; iat?: number; sub?: string };

export function createOAuth(config: BotConfig, scopes: string[], fetchImpl: Fetch = (url, init) => fetch(url, init)) {
  const redirectUri = `${config.publicUrl}/callback`;
  const clientHeaders = {
    Authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };

  async function tokenRequest(params: Record<string, string>): Promise<TokenResult> {
    const res = await fetchImpl(`${API}/api/oauth/token`, {
      method: "POST",
      headers: clientHeaders,
      body: new URLSearchParams(params),
    });
    if (!res.ok) throw new TokenError(res.status, await res.text());
    const j: any = await res.json();
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token,
      expiresAt: Date.now() + Number(j.expires_in ?? 0) * 1000,
      scope: typeof j.scope === "string" ? j.scope : null,
    };
  }

  return {
    authorizeUrl(state: string) {
      const p = new URLSearchParams({
        response_type: "code",
        client_id: config.clientId,
        scope: scopes.join(" "),
        state,
        redirect_uri: redirectUri,
      });
      return `https://joystick.tv/api/oauth/authorize?${p}`;
    },
    exchangeCode: (code: string) => tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    refresh: (refreshToken: string) => tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }),
    /**
     * Asks Joystick whether a token (access or refresh) is still good, without using it up. Rejects if Joystick doesn't
     * answer properly, so "couldn't ask" is never mistaken for "revoked".
     */
    async introspect(token: string): Promise<TokenInfo> {
      const res = await fetchImpl(`${API}/api/oauth/introspect`, { method: "POST", headers: clientHeaders, body: new URLSearchParams({ token }) });
      if (!res.ok) throw new TokenError(res.status, await res.text());
      const j: any = await res.json();
      if (typeof j?.active !== "boolean") throw new TokenError(res.status, "introspection answered without `active`");
      return j as TokenInfo;
    },
    /** Ends an install at Joystick: pass its refresh token and every token it has stops working. */
    async revoke(refreshToken: string): Promise<void> {
      const res = await fetchImpl(`${API}/api/oauth/revoke`, { method: "POST", headers: clientHeaders, body: new URLSearchParams({ token: refreshToken }) });
      if (!res.ok) throw new TokenError(res.status, await res.text());
    },
  };
}

// ---------- Gateway (one websocket per installed channel) ----------

export type GatewayOptions = {
  install: Install;
  oauth: OAuth;
  store: Store;
  config: BotConfig;
  tag: string;
  /** The bot's logger; the gateway adds `install=<id>` to every line. Defaults to one named after `tag`. */
  log?: Logger;
  onEvent: (ev: any) => void;
  onRevoked: () => void;
  onScope?: (scope: string | null) => void;
  /** Joystick refused an action on this connection (already logged; for counting). */
  onError?: () => void;
};

export class Gateway {
  private ws?: WebSocket;
  /** True once Joystick confirms the subscription on the current socket; sends wait until then. */
  private subscribed = false;
  private retries = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private install: Install;
  private outbox: Outbox;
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
    this.outbox = new Outbox((ch, msg) => this.sendNow(ch, msg), o.config.sendIntervalMs, o.config.sendQueueMax, this.log);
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

  /** Chat messages still queued to go out (shutdown waits briefly for these). */
  get waiting() {
    return this.outbox.waiting;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.watchdog);
    this.outbox.clear();
    this.ws?.close();
  }

  /** A current access token for REST calls, refreshed first if it's close to expiry (or `force`d after a 401). */
  async token(force = false): Promise<string> {
    await this.ensureFresh(force);
    return this.install.accessToken;
  }

  /** Queues a message; the outbox paces and prioritizes what actually goes out. */
  send(channelId: string, msg: Outgoing) {
    this.outbox.enqueue(channelId, msg);
  }

  /** Returns true if the install was revoked and the gateway has stopped. */
  private refreshFailed(e: unknown): boolean {
    // A gateway stopped meanwhile (e.g. replaced by a reinstall) must not revoke or touch the new install.
    if (this.stopped) return true;
    if (e instanceof TokenError && e.isRevoked) {
      this.stop();
      this.o.onRevoked();
      return true;
    }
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

  /** Returns false when the socket isn't ready, so the outbox keeps the message and tries again shortly. */
  private sendNow(channelId: string, msg: Outgoing): boolean {
    return this.action(
      msg.kind === "whisper" && msg.to
        ? { action: "send_whisper", username: msg.to, text: msg.text, channel_id: channelId }
        : { action: "send_message", text: msg.text, channel_id: channelId },
    );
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
    this.o.store.installs.update(this.install.id, tokens);
    this.install = { ...this.install, ...tokens };
    const scope = t.scope ?? tokenScope(t.accessToken);
    if (scope) this.o.onScope?.(scope);
    this.log.info("gateway.token_refreshed", "token refreshed");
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
          this.outbox.resume();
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
