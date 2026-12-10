// Every text the SDK itself shows viewers and streamers: usage lines, the command list, the link whispers and their
// fallbacks, and the labels of the settings it adds. A bot overrides any of them (`messages` on its definition), for
// its own voice or another language.

import { DEFAULT_SETTING_ERRORS } from "./settings";

export type Messages = {
  /** When a command's arguments don't fit. `line` is its usage in chat style. */
  usage(o: { emoji: string; line: string }): string;
  /** The first message of the command list (`ctx.help()`); `about` is the bot's intro, if it has one. */
  helpStart(o: { emoji: string; about: string | undefined }): string;
  /** The start of each further message when the list runs over several. */
  helpMore(o: { emoji: string }): string;
  /** Between commands in the list. */
  helpSeparator: string;

  /** The control link, whispered. */
  controlLink(o: { name: string; url: string }): string;
  /** In chat when the link can't be whispered to the streamer: where else to find it (never the link itself). */
  controlLinkElsewhereStreamer(o: { name: string }): string;
  /** In chat when the link can't be whispered to a mod. */
  controlLinkElsewhereMod(o: { name: string }): string;
  /** The overlay link, whispered. `size` is like "440 × 300", or empty. */
  overlayLink(o: { name: string; url: string; size: string }): string;
  /** In chat when the overlay link can't be whispered. */
  overlayLinkElsewhere(o: { name: string; asker: "streamer" | "mod" }): string;

  /** What control actions answer (on a page, in chat, to a Discord bot...). */
  control: {
    notInstalled: string;
    noAction(o: { id: string }): string;
    notAllowed: string;
    giveSettings: string;
    noSetting(o: { key: string }): string;
    saved: string;
    paused: string;
    resumed: string;
    badUsername: string;
    blocked(o: { username: string }): string;
    unblocked(o: { username: string }): string;
    accessReplaced: string;
    failed: string;
    unknownLink: string;
    done: string;
    /** When an action's arguments don't fit. `line` is the action's id and its arguments. */
    usage(o: { line: string }): string;
    /** The built-in actions' descriptions (listed to pages and clients, and in help). */
    what: Record<"view" | "settings.set" | "pause" | "resume" | "block" | "unblock" | "access.replace", string>;
  };

  /** Labels of the settings the SDK adds. */
  settings: {
    commandsPerMinuteLabel: string;
    commandsPerMinuteHelp: string;
    modsGetControlLinkLabel: string;
    modsGetControlLinkHelp: string;
    cooldownLabel(o: { trigger: string }): string;
    groupProtection: string;
    groupControlLink: string;
    groupCooldowns: string;
    /** Why a submitted setting can't be saved. `label` is the setting's own label. */
    errors: {
      number(o: { label: string }): string;
      boolean(o: { label: string }): string;
      choice(o: { label: string }): string;
      color(o: { label: string }): string;
      text(o: { label: string }): string;
      empty(o: { label: string }): string;
      links(o: { label: string }): string;
      /** A text setting's `pattern` didn't match; `help` is its `patternHelp`, if it has one. */
      pattern(o: { label: string; help: string | undefined }): string;
    };
  };

  /** The plain-text bodies of the web server's own error answers. */
  web: {
    tooManyRequests: string;
    internalError: string;
    notFound: string;
  };
};

export const DEFAULT_MESSAGES: Readonly<Messages> = Object.freeze({
  usage: ({ emoji, line }) => `${emoji} Usage: ${line}`,
  helpStart: ({ emoji, about }) => `${emoji} ${about ? `${about} ` : ""}Commands: `,
  helpMore: ({ emoji }) => `${emoji} `,
  helpSeparator: " · ",

  controlLink: ({ name, url }) => `🔒 ${name} control page: ${url}`,
  controlLinkElsewhereStreamer: ({ name }) =>
    `🔒 Your ${name} control page: in Joystick's Bot Marketplace open ${name}, press About Bot, then "Install on Joystick.tv" and approve. The page after that shows your private control link.`,
  controlLinkElsewhereMod: ({ name }) => `🔒 Ask the streamer for the ${name} control link: it's on their control page and install page.`,
  overlayLink: ({ name, url, size }) => `🖥️ ${name} overlay for OBS (Browser Source${size ? `, ${size}` : ""}): ${url}`,
  overlayLinkElsewhere: ({ name, asker }) => `🖥️ The ${name} overlay link is on ${asker === "streamer" ? "your" : "the streamer's"} control page.`,

  control: Object.freeze({
    notInstalled: "The bot isn't installed in that channel.",
    noAction: ({ id }: { id: string }) => `There's no action "${id}".`,
    notAllowed: "Only the streamer can do that.",
    giveSettings: "Give the settings to change.",
    noSetting: ({ key }: { key: string }) => `There's no setting "${key}".`,
    saved: "Saved.",
    paused: "Paused.",
    resumed: "Resumed.",
    badUsername: "That doesn't look like a Joystick username.",
    blocked: ({ username }: { username: string }) => `Blocked ${username}.`,
    unblocked: ({ username }: { username: string }) => `Unblocked ${username}.`,
    accessReplaced: "The old link no longer works.",
    failed: "That didn't work. Try again in a moment.",
    unknownLink: "Unknown control link.",
    done: "Done.",
    usage: ({ line }: { line: string }) => `Usage: ${line}`,
    what: Object.freeze({
      view: "The channel's settings, state and the actions available",
      "settings.set": "Changes settings",
      pause: "Pauses the bot: it stops sending chat",
      resume: "Resumes the bot",
      block: "Blocks a viewer from the bot",
      unblock: "Unblocks a viewer",
      "access.replace": "Replaces the access link: the old one stops working",
    }),
  }),

  settings: Object.freeze({
    commandsPerMinuteLabel: "Commands per minute (whole channel)",
    commandsPerMinuteHelp:
      "Commands past this in any minute are ignored. You and your mods skip this, though each of you is still limited per command, so a hijacked account can't flood chat.",
    modsGetControlLinkLabel: "Mods can get this control link",
    modsGetControlLinkHelp:
      "Off: only you get the control link. On: your mods can too. Anyone with the link can do everything here as you, so only turn this on if you trust your mods with that. Turning it off doesn't take the link back from anyone who already has it: replace the link for that.",
    cooldownLabel: ({ trigger }: { trigger: string }) => `${trigger} cooldown (seconds per viewer)`,
    groupProtection: "Spam protection",
    groupControlLink: "Control link",
    groupCooldowns: "Command cooldowns",
    errors: DEFAULT_SETTING_ERRORS,
  }),

  web: Object.freeze({
    tooManyRequests: "Too many requests",
    internalError: "Internal error",
    notFound: "Not found",
  }),
} satisfies Messages);

/** A bot's message overrides on top of the defaults. */
export type MessageOverrides = Partial<Omit<Messages, "settings" | "control" | "web">> & {
  settings?: Partial<Omit<Messages["settings"], "errors">> & { errors?: Partial<Messages["settings"]["errors"]> };
  web?: Partial<Messages["web"]>;
  control?: Partial<Omit<Messages["control"], "what">> & { what?: Partial<Messages["control"]["what"]> };
};

export const resolveMessages = (over: MessageOverrides = {}): Messages => ({
  ...DEFAULT_MESSAGES,
  ...over,
  settings: { ...DEFAULT_MESSAGES.settings, ...over.settings, errors: { ...DEFAULT_MESSAGES.settings.errors, ...over.settings?.errors } },
  web: { ...DEFAULT_MESSAGES.web, ...over.web },
  control: { ...DEFAULT_MESSAGES.control, ...over.control, what: { ...DEFAULT_MESSAGES.control.what, ...over.control?.what } },
});
