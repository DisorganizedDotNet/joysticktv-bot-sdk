import type { IconName } from "./icons";
import { createControlClient } from "../web/control-client";

/**
 * The site pages a bot's own site is built from (optional: a bot can write its own). Astro components, imported from
 * `@disorganizeddotnet/joysticktv-bot-sdk/site/<Name>.astro`.
 *
 * A bot's own look. Its site, control and legal pages use the shared theme (theme.css) and take only
 * `accent`, `accentInk` and `icon` from here, for the bot's icon tile. The rest is for its overlay and
 * any bespoke page.
 */
export type Theme = {
  bg: string;
  panel: string;
  fg: string;
  muted: string;
  accent: string;
  accentInk: string;
  danger: string;
  /** CSS font-family for headings. */
  display: string;
  /** CSS font-family for body text. */
  body: string;
  /** Google Fonts stylesheet URL, if the fonts need one. */
  fontHref?: string;
  /** The bot's icon on its site and its control page. */
  icon: IconName;
};

export type { IconName };

export type SiteLink = { label: string; href: string };
/**
 * What a bot's operator adds around its pages, all optional: links to their other sites, and a tip jar. Pass it as
 * `site` to Layout, BotLanding, Legal, Installed and ControlPage.
 */
export type Site = {
  /** Links in the header, after "How it works" (a guide, the operator's other bots). */
  nav?: SiteLink[];
  /** Links in the footer, after Terms and Privacy. */
  foot?: SiteLink[];
  /** Buttons next to "Install" on the front page. */
  hero?: SiteLink[];
  /** A note on the front page asking for tips to a Joystick account. `text` replaces the default wording before the name. */
  tipJar?: { handle: string; text?: string };
};

/**
 * The control page's secret. It lives in the address fragment (/control#k=<secret>), which browsers never send to
 * the server, so it can't end up in access logs.
 */
export const controlSecret = () => new URLSearchParams(location.hash.slice(1)).get("k") ?? "";

/** The bot's control API for this page's channel: the SDK's typed client, with the secret from the fragment. */
export const controlClient = () => createControlClient({ secret: controlSecret() });
/**
 * True only when the bot itself said this control link is dead (its JSON answer `not_found`). Any other failure (a
 * proxy's 404 while the bot restarts, a 502, a network blip) is temporary: say "couldn't load", keep polling, and clear
 * the message once a load works.
 */
export const isDeadLink = (r: { ok: boolean; code?: string }) => !r.ok && r.code === "not_found";

/** Opens the control page (the page this runs on, wherever the bot serves it) for a new secret. */
export const openControl = (secret: string) => {
  history.replaceState(null, "", `${location.pathname}#k=${encodeURIComponent(secret)}`);
  location.reload();
};
