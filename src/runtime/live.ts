// Whether each channel is live. Joystick keeps a channel's chat room open while it's offline, so chat doesn't prove a
// stream is on: Joystick's own start and end events and its stream status do. Unknown (null) until one of them says.
import { JoystickApiError } from "../joystick/http";
import type { Logger } from "../telemetry/log";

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
  const live = new Map<string, boolean>();
  const checking = new Set<string>();

  /** A stream-status answer from Joystick (or a test). */
  function apply(channelId: string, now: boolean) {
    const changed = live.get(channelId) !== now;
    if (changed) log.info("live.status", now ? "live" : "offline", { channel: channelId });
    live.set(channelId, now);
    if (changed) o.onChange(channelId, now);
  }

  /** Asks Joystick now whether the channel is live. */
  async function check(channelId: string) {
    if (checking.has(channelId)) return;
    checking.add(channelId);
    try {
      const r = await o.ask(channelId);
      if (typeof r?.live === "boolean") apply(channelId, r.live);
      else live.delete(channelId);
    } catch (e) {
      // Unknown, not guessed: bots fall back to their own judgment until Joystick answers again.
      live.delete(channelId);
      log.warn("live.check_failed", "stream status check failed", { channel: channelId, detail: e instanceof Error ? e.message.slice(0, 200) : "error" });
      if (e instanceof JoystickApiError && /not been installed/i.test(e.body)) await o.onNotInstalled(channelId);
    } finally {
      checking.delete(channelId);
    }
  }

  return {
    apply,
    check,
    /** What is known: true, false, or null while unknown. */
    now: (channelId: string) => live.get(channelId) ?? null,
    /** A start or end event said so (or a test): no catch-up is needed, the bot heard the event itself. */
    set(channelId: string, value: boolean | null) {
      if (value === null) live.delete(channelId);
      else live.set(channelId, value);
    },
    forget: (channelId: string) => void live.delete(channelId),
  };
}

export type Live = ReturnType<typeof createLive>;
