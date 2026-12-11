// The two pages of an install: /install sends the streamer to Joystick's consent screen, /callback takes them back.
import { Elysia, t } from "elysia";
import type { OAuth } from "../joystick/oauth";
import type { Install, Store } from "../storage/store";
import { sdkLogs, type Logger } from "../telemetry/log";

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
  const { oauth, store, log } = o;
  const logs = sdkLogs(log);
  return new Elysia()
    .get(installPath, ({ redirect }) => redirect(oauth.authorizeUrl(crypto.randomUUID())))
    .get(
      callbackPath,
      async ({ query, redirect }) => {
        if (query.error) return redirect(`${installedPage}#error=${encodeURIComponent(query.error)}`);
        if (!query.code) return redirect("/");
        // `state` isn't checked: installs started from Joystick's own install button arrive with an empty or unknown
        // state. That's safe here: a code is only useful with this bot's client secret, and redeeming someone else's code
        // only installs the bot on *their* channel, revealing nothing to whoever sent the link.
        try {
          const tokens = await oauth.exchangeCode(query.code);
          const install = store.installs.save(tokens);
          if (install.channelId) store.channels.setScope(install.channelId, tokens.scope);
          o.onInstalled(install);
          logs.install.info("added", "installed", { install: install.id, channel: install.channelId ?? "unknown" });
          if (!install.channelId) return redirect(installedPage);
          const row = store.channels.get(install.channelId);
          // The secret travels in the fragment, so it never reaches server logs.
          const secret = o.giveSecret ? `&k=${row.controlSecret}` : "";
          return redirect(`${installedPage}#c=${encodeURIComponent(install.channelId)}${secret}`);
        } catch (e) {
          logs.install.error("add_failed", "install failed", {}, e);
          return redirect(`${installedPage}#error=exchange`);
        }
      },
      { query: t.Object({ code: t.Optional(t.String()), state: t.Optional(t.String()), error: t.Optional(t.String()) }) },
    );
}
