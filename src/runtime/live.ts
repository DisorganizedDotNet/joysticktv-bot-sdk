// Whether each channel is live. Joystick keeps a channel's chat room open while it's offline, so chat doesn't prove a
// stream is on: Joystick's own start and end events and its stream status do. Unknown (null) until one of them says.
import { JoystickApiError } from "../joystick/http";
import { sdkLogs, type Logger } from "../telemetry/log";

export type LiveOptions = {
  log: Logger;
  /** Asks Joystick for the channel's stream status (`GET /me/stream`). */
  ask(channelId: string): Promise<{ live?: unknown } | null>;
  /**
   * Joystick's status says something the bot didn't hear as an event: the first answer after a restart, or a start or
   * end event missed while the bot was down.
   */
  onChange(channelId: string, live: boolean): void;
  /** Joystick answered that the bot isn't installed in the channel. */
  onNotInstalled(channelId: string): Promise<void>;
};

export function createLive(o: LiveOptions) {
  const { log } = o;
  const logs = sdkLogs(log);
  /** What is known right now. A channel is missing while it's unknown (not asked yet, or Joystick didn't answer). */
  const live = new Map<string, boolean>();
  /**
   * What the bot last heard, from an event or from Joystick's status. It outlives a failed check, so one answer that
   * doesn't arrive can't make the next one look like news.
   */
  const heard = new Map<string, boolean>();
  /** When the last start or end event arrived, so an answer asked for before it can be told from one asked after. */
  const eventAt = new Map<string, number>();
  const checking = new Set<string>();
  /** Channels whose last status check failed: the next one that works says so. */
  const failing = new Set<string>();

  /** A stream-status answer from Joystick (or a test), asked for at `askedAt`. */
  function apply(channelId: string, now: boolean, askedAt = performance.now()) {
    // A start or end event that arrived after the question was asked is newer than this answer.
    if ((eventAt.get(channelId) ?? 0) > askedAt) return;
    const changed = heard.get(channelId) !== now;
    if (changed) logs.live.info("changed", now ? "live" : "offline", { channel: channelId });
    live.set(channelId, now);
    heard.set(channelId, now);
    if (changed) o.onChange(channelId, now);
  }

  /** Asks Joystick now whether the channel is live. */
  async function check(channelId: string) {
    if (checking.has(channelId)) return;
    checking.add(channelId);
    // Measured on a clock that only goes forward: the wall clock can be set back, and an event must never look newer
    // than every answer after it.
    const askedAt = performance.now();
    const eventSince = () => (eventAt.get(channelId) ?? 0) > askedAt;
    try {
      const r = await o.ask(channelId);
      if (typeof r?.live === "boolean") {
        if (failing.delete(channelId)) logs.live.info("check_recovered", "stream status check works again", { channel: channelId });
        apply(channelId, r.live, askedAt);
      }
      else {
        if (!eventSince()) live.delete(channelId);
        failing.add(channelId);
        logs.live.warn("check_failed", "stream status answer had no `live`", { channel: channelId });
      }
    } catch (e) {
      // Unknown, not guessed: bots fall back to their own judgment until Joystick answers again. Unless a start or end
      // event arrived while this was being asked: that is known, and newer.
      if (!eventSince()) live.delete(channelId);
      failing.add(channelId);
      logs.live.warn("check_failed", "stream status check failed", { channel: channelId, detail: e instanceof Error ? e.message.slice(0, 200) : "error" });
      try {
        if (e instanceof JoystickApiError && /not been installed/i.test(e.body)) await o.onNotInstalled(channelId);
      } catch (err) {
        logs.live.error("uninstall_check_failed", "couldn't follow up a 'not installed' answer", { channel: channelId }, err);
      }
    } finally {
      checking.delete(channelId);
    }
  }

  return {
    apply,
    check,
    /** What is known: true, false, or null while unknown. */
    now: (channelId: string) => live.get(channelId) ?? null,
    /**
     * A start or end event said so: the bot heard it itself, so no catch-up is needed. `null` (tests) forgets
     * everything about the channel, as a restart does.
     */
    set(channelId: string, value: boolean | null) {
      if (value === null) {
        live.delete(channelId);
        heard.delete(channelId);
        return;
      }
      live.set(channelId, value);
      heard.set(channelId, value);
      eventAt.set(channelId, performance.now());
    },
    forget(channelId: string) {
      live.delete(channelId);
      heard.delete(channelId);
      eventAt.delete(channelId);
    },
  };
}

export type Live = ReturnType<typeof createLive>;
