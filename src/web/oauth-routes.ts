// The two pages of an install: /install sends the streamer to Joystick's consent screen, /callback takes them back.
import { Elysia, t } from "elysia";
import { TokenError, type OAuth } from "../joystick/oauth";
import type { Install, Store } from "../storage/store";
import { sdkLog, type Logger } from "../telemetry/log";

/** How long a code that installed the bot is remembered, so the same callback page opened again isn't told it failed. */
const REMEMBER_CODE_MS = 10 * 60_000;

export function oauthRoutes(o: {
  oauth: OAuth;
  store: Store;
  log: Logger;
  onInstalled(install: Install): void;
  paths: { installPath: string; callbackPath: string; installedPage: string };
  /** Web control is on: the installed page gets the channel's control secret (in the fragment). */
  giveSecret: boolean;
}) {
  const { installPath, callbackPath, installedPage } = o.paths;
  const { oauth, store } = o;
  const log = sdkLog(o.log, "install");
  /**
   * Codes being traded, and those that installed the bot in the last minutes: the channel each one installed (null when
   * it failed or Joystick named none). A failed code is forgotten at once, so made-up codes can't pile up here.
   */
  const traded = new Map<string, Promise<string | null>>();
  const forget = (code: string) => void traded.delete(code);

  return new Elysia()
    .get(installPath, ({ redirect }) => redirect(oauth.authorizeUrl(crypto.randomUUID())))
    .get(
      callbackPath,
      async ({ query, redirect }) => {
        if (query.error) return redirect(`${installedPage}#error=${encodeURIComponent(query.error)}`);
        if (!query.code) return redirect("/");
        const code = query.code;
        // Browsers open this page twice (a reload, a double click), and a code works once: the second one waits for the
        // first and says the bot is installed. It never gets the control secret: that went to the first one only.
        // If the first one failed, one of those waiting tries again and the rest wait for that one.
        for (let earlier; (earlier = traded.get(code)); ) {
          const channelId = await earlier;
          if (!channelId) continue;
          if (!store.installs.byChannel(channelId)) break; // removed since
          log.info("repeat_handled", "the install page was opened again with a code already used", { channel: channelId });
          return redirect(`${installedPage}#c=${encodeURIComponent(channelId)}`);
        }
        const { promise, resolve } = Promise.withResolvers<string | null>();
        traded.set(code, promise);
        let installed: string | null = null;
        // `state` isn't checked: installs started from Joystick's own install button arrive with an empty or unknown
        // state. That's safe here: a code is only useful with this bot's client secret, and redeeming someone else's code
        // only installs the bot on *their* channel, revealing nothing to whoever sent the link.
        try {
          const tokens = await oauth.exchangeCode(code);
          const install = store.installs.save(tokens);
          if (install.channelId) store.channels.setScope(install.channelId, tokens.scope);
          o.onInstalled(install);
          log.info("added", "installed", { install: install.id, channel: install.channelId ?? "unknown" });
          if (!install.channelId) return redirect(installedPage);
          installed = install.channelId;
          const row = store.channels.get(install.channelId);
          // The secret travels in the fragment, so it never reaches server logs.
          const secret = o.giveSecret ? `&k=${row.controlSecret}` : "";
          return redirect(`${installedPage}#c=${encodeURIComponent(install.channelId)}${secret}`);
        } catch (e) {
          // A code works once and not for long, so one Joystick refuses is this page opened again much later, left
          // too long, or made up by a stranger: nothing is wrong with the bot.
          if (e instanceof TokenError && e.isRevoked) log.warn("code_refused", "Joystick refused the install code (already used, expired or made up)", { status: e.status });
          else log.error("add_failed", "install failed", {}, e);
          return redirect(`${installedPage}#error=exchange`);
        } finally {
          if (installed) setTimeout(forget, REMEMBER_CODE_MS, code).unref();
          else forget(code);
          resolve(installed);
        }
      },
      { query: t.Object({ code: t.Optional(t.String()), state: t.Optional(t.String()), error: t.Optional(t.String()) }) },
    );
}
