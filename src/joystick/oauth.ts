// Joystick's OAuth: the consent link, exchanging and refreshing tokens, asking whether a token is still good, and
// ending an install. See https://support.joystick.tv/developer_support/.

/** Joystick's REST and OAuth address, unless the bot's config says otherwise. */
export const API = "https://api.joystick.tv";

/**
 * What the bot needs to act as itself: its application's credentials, where Joystick sends streamers back, and
 * Joystick's addresses.
 */
export type OAuthConfig = { clientId: string; clientSecret: string; publicUrl: string; joystickApiUrl?: string; joystickAuthorizeUrl?: string; callbackPath?: string };
/**
 * How long OAuth calls may take (a hung one would hold up a reconnect). A refresh gets longer: giving up on one that
 * Joystick then completes leaves this side holding a spent token.
 */
export type OAuthTimes = { oauthTimeoutMs: number; refreshTimeoutMs: number };
/** One install's tokens. Joystick replaces the refresh token on every refresh: always keep the newest. */
export type Tokens = { accessToken: string; refreshToken: string; expiresAt: number };

/** Joystick access tokens are JWTs carrying the installing channel's id. */
export function tokenChannel(accessToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString());
    return typeof payload.channel_id === "string" ? payload.channel_id : null;
  } catch {
    return null;
  }
}

/** The scopes granted to an install, from its access token (space-separated), or null. */
export function tokenScope(accessToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString());
    const s = payload.scope ?? payload.install_scope;
    return Array.isArray(s) ? s.join(" ") : typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

/** The subset of `fetch` the SDK uses, so tests can pass a fake. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type OAuth = ReturnType<typeof createOAuth>;
export type TokenResult = Tokens & { scope: string | null };

export class TokenError extends Error {
  /** The OAuth `error` code from the response body, e.g. "invalid_grant" or "invalid_client", if there was one. */
  readonly code: string | null;
  constructor(
    readonly status: number,
    body: string,
  ) {
    let code: unknown = null;
    try {
      code = JSON.parse(body)?.error;
    } catch {}
    const known = typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : null;
    // Joystick's answer stays out of the message (it ends up in logs): only its status and OAuth error code.
    super(`Token request failed: ${status}${known ? ` (${known})` : ""}`);
    // Only a plain OAuth error code is kept: this field is logged, and anything else in Joystick's answer isn't ours
    // to repeat.
    this.code = known;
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

export function createOAuth(config: OAuthConfig, scopes: string[], fetchImpl: Fetch = (url, init) => fetch(url, init), times: OAuthTimes = { oauthTimeoutMs: 10_000, refreshTimeoutMs: 30_000 }) {
  const redirectUri = `${config.publicUrl}${config.callbackPath ?? "/callback"}`;
  const api = config.joystickApiUrl ?? API;
  const clientHeaders = {
    Authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };

  async function tokenRequest(params: Record<string, string>, timeoutMs = times.oauthTimeoutMs): Promise<TokenResult> {
    const res = await fetchImpl(`${api}/api/oauth/token`, {
      method: "POST",
      headers: clientHeaders,
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new TokenError(res.status, await res.text());
    const j: any = await res.json();
    // An answer without both tokens is not a success: storing it would replace a working install's tokens with
    // nothing. Only the fact goes in the message: Joystick's answer can hold tokens.
    if (typeof j?.access_token !== "string" || !j.access_token || typeof j.refresh_token !== "string" || !j.refresh_token)
      throw new Error("Joystick's token answer had no access token or refresh token");
    const expiresIn = Number(j.expires_in ?? 0);
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token,
      expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 0) * 1000,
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
      return `${config.joystickAuthorizeUrl ?? "https://joystick.tv/api/oauth/authorize"}?${p}`;
    },
    exchangeCode: (code: string) => tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    refresh: (refreshToken: string) => tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }, times.refreshTimeoutMs),
    /**
     * Asks Joystick whether a token (access or refresh) is still good, without using it up. Rejects if Joystick doesn't
     * answer properly, so "couldn't ask" is never mistaken for "revoked".
     */
    async introspect(token: string): Promise<TokenInfo> {
      const res = await fetchImpl(`${api}/api/oauth/introspect`, { method: "POST", headers: clientHeaders, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(times.oauthTimeoutMs) });
      if (!res.ok) throw new TokenError(res.status, await res.text());
      const j: any = await res.json();
      if (typeof j?.active !== "boolean") throw new Error("Joystick's token introspection answered without `active`");
      return j as TokenInfo;
    },
    /** Ends an install at Joystick: pass its refresh token and every token it has stops working. */
    async revoke(refreshToken: string): Promise<void> {
      const res = await fetchImpl(`${api}/api/oauth/revoke`, { method: "POST", headers: clientHeaders, body: new URLSearchParams({ token: refreshToken }), signal: AbortSignal.timeout(times.oauthTimeoutMs) });
      if (!res.ok) throw new TokenError(res.status, await res.text());
    },
  };
}
