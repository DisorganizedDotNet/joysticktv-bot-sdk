// One place every caught error goes, so an application can send them to whatever tracks its errors.
import { sdkLog, type Logger } from "./log";

/** Where an error was caught. `where` is a handler or command name (never chat text); `channelId` when it has one. */
export type ErrorContext = { where: string; channelId?: string };
/** Called with every error the SDK catches (it has already been logged and recorded on the active span). */
export type ErrorHook = (err: unknown, context: ErrorContext) => void | Promise<void>;

/**
 * Wraps a hook so that it can never hurt the bot: not by throwing, and not by returning a promise that rejects (an
 * unhandled rejection ends the process). A hook that fails is reported in the log, at most once a minute.
 */
export function safeErrorHook(hook: ErrorHook | undefined, log?: Logger, reportEveryMs = 60_000): ErrorHook {
  let lastReported = 0;
  const report = (e: unknown) => {
    if (!log || Date.now() - lastReported < reportEveryMs) return;
    lastReported = Date.now();
    sdkLog(log, "handler").error("failed", "the onError hook itself failed: errors may not be reaching your error tracker", { where: "onError" }, e);
  };
  return (err, context) => {
    if (!hook) return;
    try {
      const result: unknown = hook(err, context);
      // Anything with a `then`, not only a native Promise: a rejection nobody handles ends the process.
      if (result && typeof (result as PromiseLike<unknown>).then === "function") Promise.resolve(result).catch(report);
    } catch (e) {
      report(e);
    }
  };
}
