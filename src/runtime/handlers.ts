// Runs the bot's own code: every handler and hook in its own span, timed, and caught. A handler that throws (now, or
// later if it's async) is logged, counted and passed to the error hook; it never reaches the rest of the bot.
import type { ErrorHook } from "../telemetry/errors";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import { withSpan } from "../telemetry/tracing";
import type { Stats } from "./stats";

export type Handlers = ReturnType<typeof createHandlers>;

export function createHandlers(o: { log: Logger; metrics: Metrics; onError: ErrorHook; stats: Stats }) {
  const log = sdkLog(o.log, "handler");
  const { metrics, onError, stats } = o;

  /** Handlers that returned a promise and haven't settled yet, so a shutdown can wait for them. */
  const running = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    running.add(p);
    void p.finally(() => running.delete(p));
  };

  /**
   * What a failed handler does: logged, counted and passed to the error hook. `where` is a handler name (onTip,
   * onChat…) or a command the bot defines, never free chat text.
   */
  const fail = (where: string, channelId?: string) => (e: unknown) => {
    stats.add("handler_errors");
    metrics.handlerError(where);
    log.error("failed", `${where} failed`, { channel: channelId, where }, e);
    onError(e, channelId === undefined ? { where } : { where, channelId });
  };

  /** Runs a bot's handler for a channel in its own span, timed. */
  function run(where: string, channelId: string, fn: () => void | Promise<void>) {
    const started = performance.now();
    const timed = () => metrics.handler(where, (performance.now() - started) / 1000);
    const done = () => (timed(), log.debug("handled", `${where} finished`, { channel: channelId, where, ms: Math.round(performance.now() - started) }));
    try {
      const r = withSpan("bot.handler", { "bot.handler": where, "joystick.channel.id": channelId }, () => fn());
      if (r instanceof Promise) track(r.then(done, (e) => (timed(), fail(where, channelId)(e))));
      else done();
    } catch (e) {
      timed();
      fail(where, channelId)(e);
    }
  }

  /**
   * Runs one of the bot's hooks that belongs to no event (onTick, onUninstall). Not tracked: a shutdown doesn't wait
   * for a tick. A promise it returns that rejects is caught like a throw.
   */
  function hook(where: string, fn: () => unknown, channelId?: string) {
    try {
      const r = fn();
      if (r instanceof Promise) r.catch(fail(where, channelId));
    } catch (e) {
      fail(where, channelId)(e);
    }
  }

  return {
    run,
    hook,
    fail,
    track,
    /** Settles when every handler that is running now has finished (a shutdown waits on this, up to a limit). */
    idle: () => Promise.allSettled([...running]).then(() => undefined),
    /** How many async handlers are still running. */
    get busy() {
      return running.size;
    },
  };
}
