import type { Elysia } from "elysia";
import type { JoystickApi } from "./api";
import type { KitConfig } from "./config";
import type { ArgsOf, CommandRow, CommandSpec, Verbs } from "./commands";
import type { Chat, Presence, Roles, StreamEvent, Tip } from "./events";
import type { Logger } from "./log";
import type { MessageKind } from "./outbox";
import type { Clock } from "./safety/limits";
import type { ViewerInput } from "./safety/safe-text";
import type { SettingsSchema, SettingsValues } from "./settings";
import type { Store } from "./store";

export type Role = "everyone" | "subscribers" | "mods" | "streamer";

/** Who the bot is. Shared by the server and its Astro pages. */
export type BotInfo = {
  /** Display name, e.g. "Hype Train". */
  name: string;
  /** Short id, e.g. "hypetrain": names the bot in logs and its default database file. */
  slug: string;
  /** The bot's one chat word: every command is `!<command> <verb>`, e.g. "hype" → `!hype`, `!hype help`. */
  command: string;
  emoji: string;
  operatorName: string;
  contactEmail: string;
};

/** What a bot does, for its own home page and the hub site. Plain data: no server imports. */
export type BotDocs = {
  /** One line for the catalog. */
  tagline: string;
  /** A short paragraph. */
  description: string;
  steps: { title: string; text: string }[];
  /** Built with `commandDocs` from the bot's command spec, so the table always matches what the bot runs. */
  commands: CommandRow[];
  overlay?: { name: string; size: string; help: string };
  /** Short facts about protection and control specific to this bot. */
  notes?: string[];
};

export type ChannelCtx<S extends SettingsSchema> = {
  channelId: string;
  settings: SettingsValues<S>;
  /** Posts in the channel's chat (paced by the outbox; dropped while the bot is paused). */
  say(text: string, kind?: Exclude<MessageKind, "whisper">): void;
};

export type CommandCtx<S extends SettingsSchema> = ChannelCtx<S> & {
  user: { username: string; roles: Roles };
  /** Words after the verb, for anything the declared arguments don't cover. Stringifying one gives its safe version. */
  args: ViewerInput[];
  /** Replies to the person who asked: in chat or by whisper, as the verb declares (a whisper falls back to chat). */
  reply(text: string): void;
  /** A problem with what they asked ("goals here are 100 to 5,000"): always whispered to them (falls back to chat). */
  fail(text: string): void;
};

/** What each verb does. Every verb in the spec needs one; `args` is typed from its declared arguments. */
export type Handlers<S extends SettingsSchema, V extends Verbs> = {
  [K in keyof V]: (ctx: CommandCtx<S>, args: ArgsOf<V[K]>) => void | Promise<void>;
};

export type Sender = (channelId: string, msg: { kind: MessageKind; text: string; to?: string }) => void;

export type Runtime<S extends SettingsSchema> = {
  info: BotInfo;
  config: KitConfig;
  store: Store;
  clock: Clock;
  settingsFor(channelId: string): SettingsValues<S>;
  channel(channelId: string): ChannelCtx<S>;
  say(channelId: string, text: string, kind?: MessageKind, to?: string, opts?: { evenIfPaused?: boolean; important?: boolean }): void;
  /**
   * Whispers `text` privately to `username` through Joystick's REST API. Use it for anything with a link: Joystick drops
   * public bot messages that link to our domain, but delivers whispers. Resolves false without the whisper permission
   * or if Joystick refuses.
   */
  whisper(channelId: string, username: string, text: string): Promise<boolean>;
  controlUrl(secret: string): string;
  /**
   * Joystick's REST API with the channel's install token (refreshed when due, retried once after a 401), e.g.
   * `rt.joystickApi(channelId, "GET", "/tip-menus")`. Needs the matching OAuth scope in `scopes`.
   */
  joystickApi: JoystickApi;
  /** The channel a control-page secret belongs to; throws a 404 for an unknown secret. For bot control routes. */
  controlChannel(secret: string): string;
  /** Whether the bot is installed in this channel right now (public pages should stop serving after an uninstall). */
  isInstalled(channelId: string): boolean;
  /**
   * Whether Joystick says the channel is live: its stream start and end events, and its stream status
   * (`GET /me/stream`) checked every minute. null while unknown (just started, or Joystick didn't answer). A channel's
   * chat room stays open while it's offline, so chat alone doesn't mean a stream is on.
   */
  liveNow(channelId: string): boolean | null;
  /**
   * This bot's log: one JSON line each, `rt.log.info("auction.sold", "auction sold", { channel, number, amount })`.
   * Shapes, counts and ids only: never a username, chat or tip text, token or control secret.
   */
  log: Logger;
};

/** An overlay's Browser Source size in OBS, in pixels. */
export type OverlaySize = { width: number; height: number };
/** "440 × 300" */
export const overlaySizeText = (s: OverlaySize) => `${s.width} × ${s.height}`;

export type AnyElysia = Elysia<any, any, any, any, any, any, any>;

export type BotDefinition<S extends SettingsSchema, V extends Verbs = Verbs> = {
  info: BotInfo;
  /** OAuth scopes requested at install. */
  scopes: string[];
  /** The bot's own Drizzle tables (the kit adds its own). */
  schema?: Record<string, unknown>;
  /** Folder with this bot's drizzle-kit migrations. */
  migrationsFolder: string;
  /** Folder with the bot's built Astro site. */
  webDist?: string;
  /**
   * The visitor's address for the per-visitor rate limit, given the request's headers and the address that opened the
   * connection. Leave it out when visitors connect directly. Behind a proxy or CDN, return the visitor's address from
   * the header that proxy sets, and only when `socketAddress` really is that proxy: a header anyone can send would let
   * a visitor pick their own address and dodge the limit.
   */
  clientIp?(headers: Headers, socketAddress: string | undefined): string;
  settings?: S;
  /** The bot's verbs (plain data from `defineCommands`, shared with its web pages). */
  commands: CommandSpec<V>;
  handlers: Handlers<S, NoInfer<V>>;
  /** Opens the `!<word> help` whisper, e.g. the rules, before the command list. */
  about?(ctx: ChannelCtx<S>): string;
  /** The channel's OBS overlay link, whispered by `!<word> overlay`. Required when the spec says `overlay: true`. */
  overlayUrl?(channelId: string): string;
  /** The overlay's Browser Source size, whispered with its link. Required with `overlayUrl`. */
  overlaySize?: OverlaySize;
  /** A second whisper after the overlay link, e.g. another overlay the bot offers. May carry links (it's a whisper). */
  overlayNote?(channelId: string): string;
  /** Tips from viewers (not blocked ones, unless `receiveBlockedTips`). Deduplicated by event id. Never a test tip. */
  onTip?(ctx: ChannelCtx<S>, tip: Tip): void;
  /**
   * Joystick's test tips (`tip.test`), which the streamer sends from their dashboard to try their setup: no tokens
   * moved, so they never reach onTip and must never count toward anything. A bot may show one on its overlay.
   */
  onTestTip?(ctx: ChannelCtx<S>, tip: Tip): void;
  /**
   * Joystick's stream status (checked every minute) says the channel is live or offline when the bot didn't hear a
   * start or end event for it: the first check after the bot restarts (a deploy), a start or end event sent while it
   * was down, or the first answer after a failed check. Not called when an event already said so. A bot that tracks
   * streams catches up here: live with no stream open, open one; offline with one open, end it. It must do nothing
   * when it already agrees (a restart mid-stream finds its stream still open in the database).
   */
  onLiveStatus?(ctx: ChannelCtx<S>, live: boolean): void;
  /**
   * Also deliver tips from blocked viewers, marked `tip.blocked`, for bots that must count every purchase
   * (e.g. a limited item's stock). Such a bot must not name or thank a blocked tipper.
   */
  receiveBlockedTips?: boolean;
  /** Every chat message from a viewer (not bots, not blocked viewers), before commands run. Runs while paused. */
  onChat?(ctx: ChannelCtx<S>, chat: Chat): void;
  /** Chat from bot accounts. It never reaches commands or onChat; this only lets a bot know which accounts are bots. */
  onBotChat?(ctx: ChannelCtx<S>, chat: Chat): void;
  /** Viewers entering or leaving the stream (needs the "View user presence" permission). */
  onPresence?(ctx: ChannelCtx<S>, presence: Presence): void;
  /** Follows, subscriptions, stream start/end and other stream events (deduplicated by event id). */
  onStreamEvent?(ctx: ChannelCtx<S>, ev: StreamEvent): void;
  /** Runs once a second. */
  onTick?(): void;
  /** The streamer revoked access: the install's tokens are already deleted. Forget or hide the channel's data. */
  onUninstall?(channelId: string): void;
  /** Extra API routes (overlay data, etc.). */
  routes?(rt: Runtime<S>): AnyElysia;
  /** Links shown on the control page, e.g. the channel's overlay. */
  links?(channelId: string): { label: string; url: string; help?: string }[];
};
