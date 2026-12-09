// One place every caught error goes, so an application can send them to whatever tracks its errors.

/** Where an error was caught. `where` is a handler or command name (never chat text); `channelId` when it has one. */
export type ErrorContext = { where: string; channelId?: string };
/** Called with every error the SDK catches (it has already been logged and recorded on the active span). */
export type ErrorHook = (err: unknown, context: ErrorContext) => void;

/** Wraps a hook so that it can never throw back into the bot. */
export function safeErrorHook(hook: ErrorHook | undefined): ErrorHook {
  return (err, context) => {
    try {
      hook?.(err, context);
    } catch {
      // An error tracker that fails must not take the bot down with it.
    }
  };
}
