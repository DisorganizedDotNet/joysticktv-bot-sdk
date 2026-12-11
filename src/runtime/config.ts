import { parseLogLevel, sdkLog, type Logger } from "../telemetry/log";

const env = Bun.env;

export const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : fallback;
};

/** Server settings every bot reads from its environment (.env on the box). */
export function loadConfig(defaults: { dbPath: string }) {
  return {
    clientId: env.JOYSTICK_CLIENT_ID ?? "",
    clientSecret: env.JOYSTICK_CLIENT_SECRET ?? "",
    // Joystick's addresses: its REST API and OAuth, its consent page, its gateway. Override to point at a test server.
    joystickApiUrl: (env.JOYSTICK_API_URL ?? "https://api.joystick.tv").replace(/\/$/, ""),
    joystickAuthorizeUrl: env.JOYSTICK_AUTHORIZE_URL ?? "https://joystick.tv/api/oauth/authorize",
    joystickGatewayUrl: env.JOYSTICK_GATEWAY_URL ?? "wss://api.joystick.tv/cable",
    // The bot's own install pages. The callback must match the redirect URL set on the bot's Joystick app.
    installPath: env.INSTALL_PATH ?? "/install",
    callbackPath: env.CALLBACK_PATH ?? "/callback",
    installedPage: env.INSTALLED_PAGE ?? "/installed",
    healthPath: env.HEALTH_PATH ?? "/health",
    publicUrl: (env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, ""),
    port: num(env.PORT, 3000),
    // The address the web server listens on. Unset: every interface, or this machine only when the test routes are on.
    host: env.HOST || undefined,
    dbPath: env.DB_PATH ?? defaults.dbPath,
    // "per-install": one gateway connection per installed channel, each handling its own channel. "single": one
    // connection for the whole bot, as Joystick's docs describe; every channel's events and chat go over it.
    gatewayConnections: (env.GATEWAY_CONNECTIONS === "single" ? "single" : "per-install") as "single" | "per-install",
    sendIntervalMs: num(env.SEND_INTERVAL_MS, 2000),
    sendQueueMax: num(env.SEND_QUEUE_MAX, 5),
    // Per-IP request budget per minute for the web API (overlays poll about once a second).
    apiRequestsPerMinute: num(env.API_REQUESTS_PER_MINUTE, 240),
    // The largest request body the web server reads. The control API and the install pages need a few kilobytes; a
    // bot whose own routes take uploads raises it.
    maxRequestBodyBytes: num(env.MAX_REQUEST_BODY_BYTES, 64 * 1024),
    enableTestRoutes: env.ENABLE_TEST_ROUTES === "true",
    // The lowest level the bot logs: debug, info (the default), warn or error. debug adds a line for each routine
    // success: every event received (with its fields' names and types), tip handled, message and whisper sent.
    logLevel: parseLogLevel(env.LOG_LEVEL),
    /** @deprecated No effect: every event is logged at `debug` as `event.received` (set LOG_LEVEL=debug). */
    logRawTips: env.LOG_RAW_TIPS !== "false",
  };
}

export type BotConfig = ReturnType<typeof loadConfig>;

/** Whether a URL's host is this machine or a name reserved for testing (`.localhost`, `.test`). */
export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1" || host.endsWith(".localhost") || host.endsWith(".test");
  } catch {
    return false;
  }
}

/**
 * Refuses settings that would be unsafe to run with. The test routes let anyone who can reach the bot send it chat and
 * tips as anybody, the streamer included; on a public address that hands out every channel's control link.
 */
export function checkConfig(config: BotConfig, slug: string) {
  if (config.enableTestRoutes && !isLocalUrl(config.publicUrl))
    throw new Error(`${slug}: ENABLE_TEST_ROUTES is on but PUBLIC_URL (${config.publicUrl}) is not a local address. The test routes let anyone act as any streamer: turn them off, or use localhost or a .test name.`);
  // And they are only ever served to this machine, whatever address is asked for.
  if (config.enableTestRoutes && config.host && !["127.0.0.1", "::1", "[::1]", "localhost"].includes(config.host))
    throw new Error(`${slug}: ENABLE_TEST_ROUTES is on but HOST (${config.host}) is not this machine only. Use 127.0.0.1, or turn the test routes off.`);
}

/** Says, when the bot starts, what in its settings needs attention. */
export function reportConfig(config: BotConfig, log: Logger) {
  const say = sdkLog(log, "config");
  if (!config.clientId || !config.clientSecret) say.warn("credentials_misconfigured", "JOYSTICK_CLIENT_ID / JOYSTICK_CLIENT_SECRET not set");
  if (config.enableTestRoutes) say.warn("test_routes_enabled", "test routes enabled: POST /api/test/tip, /api/test/chat");
}

/**
 * The address the web server listens on, or undefined for every interface. With the test routes on it is this machine
 * only, whatever PUBLIC_URL says. A name can resolve to one address family only ("localhost" is ::1 alone on some
 * machines), so an address is used.
 */
export function listenAddress(config: BotConfig): string | undefined {
  const asked = config.host === "localhost" ? "127.0.0.1" : config.host?.replace(/^\[|\]$/g, "");
  if (asked) return asked;
  if (!config.enableTestRoutes) return undefined;
  return new URL(config.publicUrl).hostname.replace(/^\[|\]$/g, "") === "::1" ? "::1" : "127.0.0.1";
}
