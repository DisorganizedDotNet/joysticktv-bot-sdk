import { DEFAULT_GATEWAY_TIMES } from "../joystick/gateway";
import { MAX_FRAMES, MAX_VALUE } from "../telemetry/log";
import { JOURNAL_BUSY_MS, MAX_TIPS_WAITING, MAX_WAIT_MS, OUTBOX_RETRY_MS } from "./outbox";

// Every timing, limit and size the SDK works with, in one place, with the value it uses unless a bot says otherwise
// (`tuning` on the bot definition: any subset). Per bot, never global: several bots in one process don't share them.

export type Tuning = {
  // ---------- commands ----------
  /** Each mod (and the streamer) may run each command at most this often a minute: a hijacked account can't flood. */
  modCommandsPerMinute: number;
  /** The longest help or command-list message sent at once; longer ones go out in parts. */
  helpChunkChars: number;
  /** Seconds before the same person can be sent the control or overlay link again. */
  linkResendSeconds: number;
  /** The "commands per minute (whole channel)" setting: its default and highest value. */
  commandsPerMinuteDefault: number;
  commandsPerMinuteMax: number;
  /** The highest a command's cooldown setting can go, in seconds. */
  cooldownMaxSeconds: number;

  // ---------- tips ----------
  /** How long a run of a tip's handler holds the tip; an async run renews it. Also how long a crashed run's tip waits. */
  tipLeaseMs: number;
  /** Waits before each retry of a tip whose handler failed. After the last, the tip is given up on. */
  tipRetryMs: number[];
  /** An async tip handler still running after this long stops being protected: its tip may be started again. */
  tipHandlerTimeoutMs: number;
  /** Tips held in memory while the database can't take them. Past this, the oldest is dropped. */
  tipsParkedMax: number;
  /** How long a tip whose bot has no tip handler waits before it is tried again. */
  tipNoHandlerRetryMs: number;
  /**
   * With `typedTipMessages`: how long a tip that came without a message waits for the tipper's `!tip` chat line, and
   * how long such a line waits for its tip.
   */
  typedTipWaitMs: number;
  /** Tips given up on are kept this long, then deleted. */
  tipsAbandonedKeepMs: number;

  // ---------- outgoing chat ----------
  /** Chat waiting longer than this to go out is dropped as stale. After a restart, older waiting chat isn't sent. */
  outboxMaxWaitMs: number;
  /** Tip lines waiting at once, per channel; past this the oldest goes. */
  outboxMaxTipsWaiting: number;
  /** After a database write fails, how long outgoing chat skips recording itself before trying again. */
  outboxJournalBusyMs: number;
  /** How soon a message that couldn't be sent is tried again. */
  outboxRetryMs: number;

  // ---------- streams and live status ----------
  /** How often each channel's live status is asked of Joystick. */
  liveCheckMs: number;
  /** A second stream start within this long of the first is the same stream. */
  sameStreamMs: number;
  /** For this long after an end event, Joystick's status saying "live" is lag, not a new stream. */
  statusLagMs: number;

  // ---------- installs and tokens ----------
  /** Tokens are refreshed this long before they expire. */
  refreshEarlyMs: number;
  /** A token refresh request is given up after this long. */
  refreshTimeoutMs: number;
  /** Other OAuth requests (install, introspection) are given up after this long. */
  oauthTimeoutMs: number;
  /** After a failed refresh, the wait before the next try grows from this... */
  refreshRetryMs: number;
  /** ...to at most this. */
  refreshRetryMaxMs: number;
  /** A stopping bot waits this long for a token refresh in flight. */
  shutdownRefreshWaitMs: number;
  /** How long a channel waits before Joystick is asked again whether the bot is still installed there. */
  uninstallRecheckMs: number;

  // ---------- the gateway ----------
  /** No message from the gateway for this long means the connection is dead. */
  gatewayStaleMs: number;
  /** Reconnect waits start here and double each time... */
  gatewayReconnectBaseMs: number;
  /** ...up to this. */
  gatewayReconnectMaxMs: number;
  /** While a refresh token stands refused, how often a connection asks whether its access token still works. */
  gatewayAccessCheckMs: number;
  /** How often a connection checks whether it has gone stale. */
  gatewayWatchdogMs: number;
  /** How often tokens are checked for being due a refresh. */
  tokenCheckMs: number;

  // ---------- Joystick's REST API ----------
  /** A request to Joystick's REST API is given up after this long. */
  restTimeoutMs: number;

  // ---------- web ----------
  /** The per-visitor rate limit's window. */
  webRateWindowMs: number;

  // ---------- upkeep ----------
  /** How often the bot logs its heartbeat. */
  heartbeatMs: number;
  /** How often the bot records that it is alive, so the next run knows how long it was down (`rt.downtime()`). */
  aliveEveryMs: number;
  /**
   * Presence with no leave event (Joystick sends none for viewers still there when a stream ends) stops counting this
   * long after the viewer's last sign: arriving, or chatting or tipping while here.
   */
  presenceStaleMs: number;
  /**
   * Chat and tips this soon after a stream ended still belong to it (goodbyes, messages in flight):
   * `rt.streams.forActivity`. A start this soon after the end resumes that stream (same number).
   */
  streamGraceMs: number;
  /** How long `onShutdown` may take before the process exits anyway. */
  shutdownHookMs: number;
  /** At shutdown, how long running handlers and queued chat get to finish. */
  shutdownDrainMs: number;
  /** At shutdown, how long the web server gets to close. */
  serverStopWaitMs: number;
  /** How often `onTick` runs. */
  tickMs: number;
  /** How often tips waiting for a retry are looked for. */
  retryPassMs: number;
  /** How often old records (seen events, given-up tips) are cleaned up. */
  housekeepingMs: number;
  /** Event ids are remembered this long, so a repeat is recognised. */
  seenEventsKeepMs: number;
  /** A failing error hook is reported at most this often. */
  errorHookReportMs: number;
  /** A tip that can't be stored is said again at most this often. */
  failingTipNoticeMs: number;

  // ---------- memory bounds ----------
  /** Most keys a rate limiter or cooldown table holds before it sheds old ones. */
  limiterMaxKeys: number;
  /** Longest single log value, in characters. */
  logMaxValue: number;
  /** Most stack frames a logged error keeps. */
  logMaxFrames: number;
};

export const DEFAULT_TUNING: Readonly<Tuning> = Object.freeze({
  modCommandsPerMinute: 20,
  helpChunkChars: 400,
  linkResendSeconds: 30,
  commandsPerMinuteDefault: 20,
  commandsPerMinuteMax: 120,
  cooldownMaxSeconds: 600,

  tipLeaseMs: 30_000,
  tipRetryMs: [2_000, 10_000, 60_000, 300_000, 900_000],
  tipHandlerTimeoutMs: 120_000,
  tipsParkedMax: 1000,
  tipNoHandlerRetryMs: 3_600_000,
  typedTipWaitMs: 5_000,
  tipsAbandonedKeepMs: 30 * 86_400_000,

  outboxMaxWaitMs: MAX_WAIT_MS,
  outboxMaxTipsWaiting: MAX_TIPS_WAITING,
  outboxJournalBusyMs: JOURNAL_BUSY_MS,
  outboxRetryMs: OUTBOX_RETRY_MS,

  liveCheckMs: 60_000,
  sameStreamMs: 10 * 60_000,
  statusLagMs: 10 * 60_000,

  refreshEarlyMs: DEFAULT_GATEWAY_TIMES.refreshEarlyMs,
  refreshTimeoutMs: 30_000,
  oauthTimeoutMs: 10_000,
  refreshRetryMs: DEFAULT_GATEWAY_TIMES.refreshRetryMs,
  refreshRetryMaxMs: DEFAULT_GATEWAY_TIMES.refreshRetryMaxMs,
  shutdownRefreshWaitMs: 8000,
  uninstallRecheckMs: 10 * 60_000,

  gatewayStaleMs: DEFAULT_GATEWAY_TIMES.staleMs,
  gatewayReconnectBaseMs: DEFAULT_GATEWAY_TIMES.reconnectBaseMs,
  gatewayReconnectMaxMs: DEFAULT_GATEWAY_TIMES.reconnectMaxMs,
  gatewayAccessCheckMs: DEFAULT_GATEWAY_TIMES.accessCheckMs,
  gatewayWatchdogMs: DEFAULT_GATEWAY_TIMES.watchdogMs,
  tokenCheckMs: DEFAULT_GATEWAY_TIMES.freshCheckMs,

  restTimeoutMs: 10_000,

  webRateWindowMs: 60_000,

  heartbeatMs: 60_000,
  aliveEveryMs: 1000,
  presenceStaleMs: 12 * 3_600_000,
  streamGraceMs: 15 * 60_000,
  shutdownHookMs: 5000,
  shutdownDrainMs: 3000,
  serverStopWaitMs: 500,
  tickMs: 1000,
  retryPassMs: 1000,
  housekeepingMs: 3_600_000,
  seenEventsKeepMs: 7 * 86_400_000,
  errorHookReportMs: 60_000,
  failingTipNoticeMs: 60_000,

  limiterMaxKeys: 100_000,
  logMaxValue: MAX_VALUE,
  logMaxFrames: MAX_FRAMES,
});

/** The defaults with a bot's overrides on top. Rejects values that can't work, so a typo fails at startup. */
export function resolveTuning(over: Partial<Tuning> = {}): Tuning {
  for (const k of Object.keys(over)) if (!Object.hasOwn(DEFAULT_TUNING, k)) throw new Error(`tuning.${k}: there's no such value`);
  const t: Tuning = { ...DEFAULT_TUNING, tipRetryMs: [...DEFAULT_TUNING.tipRetryMs], ...over };
  for (const [k, v] of Object.entries(t)) {
    if (k === "tipRetryMs") {
      if (!Array.isArray(v) || v.some((x) => !Number.isFinite(x) || x < 0)) throw new Error(`tuning.tipRetryMs: a list of waits in milliseconds, each 0 or more`);
      continue;
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`tuning.${k}: must be a number, 0 or more (got ${String(v)})`);
  }
  return t;
}
