import type { StreamSession } from "./streams";
import type { Elysia } from "elysia";
import type { JoystickApi } from "../joystick/http";
import type { BotConfig } from "./config";
import type { ArgsOf, CommandRow, Commands, CommandSpec } from "./commands";
import type { ActionDef, Actor, ActionInfo, ControlResult, ControlView } from "./control";
import type { MessageOverrides } from "./messages";
import type { Tuning } from "./tuning";
import type { Chat, ChatEdit, Presence, Roles, StreamEvent, Tip } from "../joystick/events";
import type { ErrorHook } from "../telemetry/errors";
import type { Flags } from "../telemetry/flags";
import type { Logger } from "../telemetry/log";
import type { MessageKind } from "./outbox";
import type { JoystickClient } from "../joystick/rest";
import type { Clock } from "./safety/limits";
import type { ViewerInput } from "./safety/safe-text";
import type { SettingsSchema, SettingsValues } from "./settings";
import type { Store } from "../storage/store";

export type Role = "everyone" | "subscribers" | "mods" | "streamer";

/** Who the bot is. Plain data, so the bot's web pages can import it too. */
export type BotInfo = {
  /** Display name, e.g. "Song Queue". */
  name: string;
  /** Short id, e.g. "songqueue": names the bot in logs, metrics and its default database file. */
  slug: string;
  emoji: string;
  operatorName: string;
  contactEmail: string;
};

/** What a bot does, for its web pages. Plain data: no server imports. */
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
  /**
   * Whispers the commands this person can use (and the control actions they can run in chat), with the bot's `about`
   * first. For a bot's own help command, if it wants one.
   */
  help(): void;
  /** Whispers the channel's overlay link (the bot's `overlayUrl`) to mods and the streamer. For a bot's own command. */
  sendOverlayLink(): void;
  /**
   * Whispers the channel's control link (web control must be on) to the streamer, or to a mod when the streamer allows
   * it. Never in public chat: Joystick drops bot messages that link to a domain it hasn't allowed.
   */
  sendControlLink(): void;
};

/** What each command does, by command id. Every command needs one; `args` is typed from its declared arguments. */
export type Handlers<S extends SettingsSchema, C extends Commands> = {
  [K in keyof C]: (ctx: CommandCtx<S>, args: ArgsOf<C[K]>) => void | Promise<void>;
};

/**
 * Control, if the bot offers it: the actions a streamer (and, where allowed, mods) can run, and which transports expose
 * them. Every part is optional.
 */
export type ControlConfig<S extends SettingsSchema> = {
  /** The bot's own actions, by id (approve a dare, add a reward...). The SDK's are always there. */
  actions?: Record<string, ActionDef<NoInfer<S>, any, any>>;
  /** Who may run each action (the SDK's or the bot's), overriding its default. */
  who?: Partial<Record<string, "streamer" | "mods">>;
  /**
   * The web API: `GET <path>` for the channel's view, `POST <path>/actions/<id>` to run one. The channel's secret goes
   * in a header, never the URL. Usable by a page or any HTTP client (a Discord bot, a script). `true` for the defaults.
   */
  web?:
    | boolean
    | {
        /** Default "/api/control". */
        path?: string;
        /** Default "x-control-secret". */
        header?: string;
        /** The page the access link opens, with the secret in its fragment as `#k=`. Default "/control". */
        page?: string;
      };
  /**
   * Chat: actions as commands, `<trigger> <action> [args]` (e.g. `!dare pause`, `!dare approve 3`). The SDK's actions
   * are `pause`, `resume`, `block`, `unblock` and `set <setting> <value>` in chat unless renamed.
   */
  chat?: {
    trigger: string;
    /** Which actions chat offers, by id. Default: every action except `view` and `access.replace`. */
    actions?: string[];
    /** Chat words for actions, by id, e.g. `{ "settings.set": "set" }`. */
    names?: Partial<Record<string, string>>;
  };
};

export type Sender = (channelId: string, msg: { kind: MessageKind; text: string; to?: string }) => void;

/** Someone in a channel's stream (see `rt.presence`). */
/** A tip taken in but not handled yet (see `rt.tipsWaiting`): `receivedAt` is when Joystick's event arrived. */
export type WaitingTip = { username: string; amount: number; receivedAt: number; test?: true };
export type PresentViewer = { username: string; since: number; lastSeenAt: number };

export type Runtime<S extends SettingsSchema> = {
  info: BotInfo;
  config: BotConfig;
  store: Store;
  clock: Clock;
  settingsFor(channelId: string): SettingsValues<S>;
  channel(channelId: string): ChannelCtx<S>;
  say(channelId: string, text: string, kind?: MessageKind, to?: string, opts?: { evenIfPaused?: boolean; important?: boolean }): void;
  /**
   * Whispers `text` privately to `username` through Joystick's REST API. Use it for anything with a link: Joystick drops
   * public bot messages that link to a domain it hasn't allowed, but delivers whispers. Resolves false without the
   * whisper permission or if Joystick refuses.
   */
  whisper(channelId: string, username: string, text: string): Promise<boolean>;
  /**
   * Joystick's REST API with the channel's install token (refreshed when due, retried once after a 401), e.g.
   * `rt.joystickApi(channelId, "GET", "/tip-menus")`. Needs the matching OAuth scope in `scopes`.
   */
  joystickApi: JoystickApi;
  /**
   * Joystick's REST API for one channel, one method per endpoint: `rt.joystick(channelId).tipMenus.list()`,
   * `.moderation.mute(chat.eventId)`, `.followers()`. Each needs its OAuth scope in `scopes`.
   */
  joystick(channelId: string): JoystickClient;
  /**
   * Removes the bot from a channel from the bot's side: ends the install at Joystick, deletes its tokens here, kills
   * its control link and calls `onUninstall`. Resolves false if the channel has no install.
   */
  uninstall(channelId: string): Promise<boolean>;
  /** Whether the bot is installed in this channel right now (public pages should stop serving after an uninstall). */
  isInstalled(channelId: string): boolean;
  /** Every channel the bot is installed in right now. */
  installedChannels(): string[];
  /**
   * Tips Joystick sent for the channel that the bot hasn't finished handling yet, oldest first: one waiting a few
   * seconds for the tipper's `!tip` chat line (`typedTipMessages`), or one whose handler failed and waits for its retry.
   * One given up on isn't here (it will never count). A bot with a deadline ("pay by ...") checks this before treating a
   * payment as missed, so a tip that came in time but isn't counted yet is never taken for a late one.
   */
  tipsWaiting(channelId: string): WaitingTip[];
  /**
   * Whether Joystick says the channel is live: its stream start and end events, and its stream status
   * (`GET /me/stream`) checked every minute. null while unknown (just started, or Joystick didn't answer). A channel's
   * chat room stays open while it's offline, so chat alone doesn't mean a stream is on.
   */
  liveNow(channelId: string): boolean | null;
  /**
   * The channel's streams, kept in the database: `rt.streams.current(channelId)` is the stream on now (`endedAt` null),
   * or the last one, or null before the first. Numbered from 1 per channel, for anything "per stream". Opened and
   * closed by Joystick's start and end events, and by its stream status for ones the bot didn't hear.
   */
  streams: {
    current(channelId: string): StreamSession | null;
    /**
     * The stream that activity now (chat, a tip, someone arriving) belongs to: the one on, or the last one if it ended
     * within `tuning.streamGraceMs` (goodbyes and messages in flight). null while the channel is offline.
     */
    forActivity(channelId: string): StreamSession | null;
  };
  /**
   * Who is in the channel's stream right now, by Joystick's enter and leave events, kept across restarts: `since` when
   * they arrived (presence carried over from before a stream started keeps its time), `lastSeenAt` their last sign
   * (arriving, or chatting or tipping while here). Presence Joystick never ended with a leave event stops counting
   * `tuning.presenceStaleMs` after the last sign. `here` leaves out the channel's owner (see `isStreamer`).
   */
  presence: {
    here(channelId: string): PresentViewer[];
    of(channelId: string, username: string): PresentViewer | null;
  };
  /**
   * Whether this username is the channel's owner, as their chat messages name them (case doesn't matter). False until
   * the bot has seen chat in the channel.
   */
  isStreamer(channelId: string, username: string): boolean;
  /** The channel owner's Joystick username, as chat messages name them; null until the bot has seen chat there. */
  streamerName(channelId: string): string | null;
  /** Whether the channel's install may whisper (the streamer granted `chat:whisper:write`). */
  canWhisper(channelId: string): boolean;
  /**
   * The scopes the streamer granted the channel's install, as Joystick reported them; null when it didn't say (or the
   * bot has no record of the channel). A bot asking for an optional scope checks it here.
   */
  grantedScopes(channelId: string): string[] | null;
  /** Whether the streamer has paused the bot in this channel (see `onPauseChange`). */
  isPaused(channelId: string): boolean;
  /**
   * A short id that changes with every install of the bot in the channel (a reinstall, or a control secret replaced):
   * for an overlay left open to notice it is looking at a new install. Hashed, so it gives away neither the secret nor
   * how many installs there have been. null when the bot isn't installed there.
   */
  installEpoch(channelId: string): string | null;
  /**
   * The bot's downtime before this run: `from` when the last run was last seen alive (it records that every second),
   * `to` when this one was created. null on the very first run. For clocks that should give back the time nobody was
   * watching chat; the bot decides how short a gap is just a restart.
   */
  downtime(): { from: number; to: number } | null;
  /**
   * This bot's log: one JSON line each, `rt.log.info("song.queued", "song queued", { channel, position })`. Levels: `debug` (routine), `info`, `warn`, `error`; `LOG_LEVEL` picks the lowest written.
   * Shapes, counts and ids only: never a username, chat or tip text, token or control secret.
   */
  log: Logger;
  /**
   * Feature flags, asked per channel: `await rt.flags.boolean("new-scoring", false, { channelId })`. Every flag is its
   * default until the application sets an OpenFeature provider.
   */
  flags: Flags;
  /** The bot's timings and limits in force (its `tuning` over the defaults). */
  tuning: Tuning;
  /**
   * Control, from code: run an action for a channel as a given actor (for your own transport, e.g. a Discord bot in the
   * same process, after it has decided who the person is and which channel they control), list the actions, or get a
   * channel's access link when web control is on.
   */
  control: {
    run(channelId: string, actor: Actor, action: string, args?: Record<string, unknown>): Promise<ControlResult>;
    actions(): ActionInfo[];
    view(channelId: string): ControlView;
    /** The channel's web access link, or null when web control is off. */
    link(channelId: string): string | null;
  };
};

/** An overlay's Browser Source size in OBS, in pixels. */
export type OverlaySize = { width: number; height: number };
/** "440 × 300" */
export const overlaySizeText = (s: OverlaySize) => `${s.width} × ${s.height}`;

export type AnyElysia = Elysia<any, any, any, any, any, any, any>;

export type BotDefinition<S extends SettingsSchema, C extends Commands = Commands> = {
  info: BotInfo;
  /** OAuth scopes requested at install. */
  scopes: string[];
  /** The bot's own Drizzle tables (the SDK adds its own). */
  schema?: Record<string, unknown>;
  /**
   * Folder with the bot's own Drizzle migrations, for its own tables. Leave it out if the bot has none. The SDK's
   * tables aren't part of it: the SDK migrates those itself.
   */
  migrationsFolder?: string;
  /** Folder with the bot's built static site (control page, overlay, landing page), served as it is. */
  webDist?: string;
  /**
   * The visitor's address for the per-visitor rate limit, given the request's headers and the address that opened the
   * connection. Leave it out when visitors connect directly. Behind a proxy or CDN, return the visitor's address from
   * the header that proxy sets, and only when `socketAddress` really is that proxy: a header anyone can send would let
   * a visitor pick their own address and dodge the limit.
   */
  clientIp?(headers: Headers, socketAddress: string | undefined): string;
  settings?: S;
  /** The bot's commands (plain data from `defineCommands` or `wordCommands`, shared with its web pages). */
  commands: CommandSpec<C>;
  handlers: Handlers<S, NoInfer<C>>;
  /** Control (settings, pause, blocking, the bot's own actions) and how it's reached. Leave out for none. */
  control?: ControlConfig<S>;
  /** Timings, limits and sizes, any subset (see `DEFAULT_TUNING`). */
  tuning?: Partial<Tuning>;
  /** The texts the SDK shows people, any subset (see `DEFAULT_MESSAGES`). */
  messages?: MessageOverrides;
  /** Opens `ctx.help()`, e.g. the rules, before the command list. */
  about?(ctx: ChannelCtx<S>): string;
  /** The channel's OBS overlay link, for `ctx.sendOverlayLink()`. */
  overlayUrl?(channelId: string): string;
  /**
   * The overlay's Browser Source size, whispered with its link. A function when the size depends on the channel (an
   * overlay whose looks, picked in a setting, differ in size).
   */
  overlaySize?: OverlaySize | ((channelId: string) => OverlaySize);
  /** A second whisper after the overlay link, e.g. another overlay the bot offers. May carry links (it's a whisper). */
  overlayNote?(channelId: string): string;
  /** Tips from viewers (not blocked ones, unless `receiveBlockedTips`). Deduplicated by event id. Never a test tip. */
  onTip?(ctx: ChannelCtx<S>, tip: Tip): void;
  /**
   * Joystick's test tips (`tip.test`), which the streamer sends to try their setup: no tokens
   * moved, so they never reach onTip and must never count toward anything. A bot may show one on its overlay.
   */
  onTestTip?(ctx: ChannelCtx<S>, tip: Tip): void;
  /**
   * Joystick's stream status (checked every minute) says the channel is live or offline when the bot didn't hear a
   * start or end event for it: the first check after the bot restarts, or a start or end event it missed. Not called
   * when an event already said so, nor when a check fails and the next one says what was already known. A bot that tracks
   * streams catches up here: live with no stream open, open one; offline with one open, end it. It must do nothing
   * when it already agrees (a restart mid-stream finds its stream still open in the database).
   */
  onLiveStatus?(ctx: ChannelCtx<S>, live: boolean): void;
  /**
   * A stream started (see `rt.streams`): from Joystick's start event, or its stream status when the bot missed the
   * event. Once per stream, after it is recorded. A bot restarting mid-stream doesn't get it again. A start within
   * `tuning.streamGraceMs` of the last end resumes that stream: this is called again with the same number (after its
   * `onStreamEnd`), so compare numbers to tell a resumed stream from a new one.
   */
  onStreamStart?(ctx: ChannelCtx<S>, stream: StreamSession): void;
  /** A stream ended (from Joystick's end event, its stream status, or the bot being removed). Once per stream. */
  onStreamEnd?(ctx: ChannelCtx<S>, stream: StreamSession): void;
  /**
   * How many more times `onTip` may be run for a tip after a run that failed or never finished: 5 by default (after 2
   * seconds, 10 seconds, 1 minute, 5 minutes and 15 minutes), at most 5. Set 0 for a handler that must never be run
   * twice for one tip: a tip whose only run fails is then reported (`tip.handling_failed`) and kept, not retried.
   */
  tipRetries?: number;
  /**
   * Also deliver tips from blocked viewers, marked `tip.blocked`, for bots that must count every purchase
   * (e.g. a limited item's stock). Such a bot must not name or thank a blocked tipper.
   */
  receiveBlockedTips?: boolean;
  /**
   * Set when the bot reads what a viewer typed after `!tip <amount>` (`tip.message`). Joystick's tipped event doesn't
   * carry that text; it is only in the viewer's own `!tip <amount> <message>` chat line. With this on, the SDK pairs
   * the two (same channel, viewer and amount, within `typedTipWaitMs`, either order) and `onTip` gets the tip once,
   * with the typed message. The cost: a tip that came without a message reaches `onTip` only when its line arrives,
   * or after that wait without one. The tip is stored while it waits, so a restart doesn't lose it (it is then handled
   * without the message). Tip-menu purchases carry their item's title and never wait.
   */
  typedTipMessages?: boolean;
  /**
   * Every chat message from a viewer (not bots, not blocked viewers), before commands run. Runs while paused.
   * Deduplicated by event id. Check `chat.visibility` before repeating anything in public: only "public" is ordinary chat.
   */
  onChat?(ctx: ChannelCtx<S>, chat: Chat): void;
  /**
   * A viewer edited a message (`edit.eventId` is the message, `edit.previousText` what it said). Edits never run
   * commands; a bot that keeps or shows viewer text can follow them here. Not bots, not blocked viewers.
   */
  onChatEdit?(ctx: ChannelCtx<S>, edit: ChatEdit): void;
  /** Chat from bot accounts. It never reaches commands or onChat; this only lets a bot know which accounts are bots. */
  onBotChat?(ctx: ChannelCtx<S>, chat: Chat): void;
  /** Viewers entering or leaving the stream (needs the "View user presence" permission). */
  onPresence?(ctx: ChannelCtx<S>, presence: Presence): void;
  /**
   * Follows, subscriptions, stream start and end, tip goals and every other event Joystick sends (deduplicated by
   * event id). New types arrive here as Joystick adds them: ignore the ones you don't know. `eventData` types the
   * payload of the known ones.
   */
  onStreamEvent?(ctx: ChannelCtx<S>, ev: StreamEvent): void;
  /** Runs once a second. */
  onTick?(): void;
  /** The streamer paused or resumed the bot in a channel (a control action, from chat, the web or code). */
  onPauseChange?(ctx: ChannelCtx<S>, paused: boolean): void;
  /**
   * Runs when the bot is stopping (SIGTERM or SIGINT), after its connections and database have closed and before the
   * process exits: the place to send what telemetry is still buffered. The process exits when it settles, or after
   * five seconds.
   */
  onShutdown?(): void | Promise<void>;
  /**
   * Every error the SDK catches: a handler or command that threw, a failed tick, a failed request. It has already been
   * logged and recorded on its trace; this is for sending it to whatever tracks your errors. `context.where` is a
   * handler or command name. Never called with a viewer's name or text, unless the error's own message carries one.
   */
  onError?: ErrorHook;
  /**
   * The bot was removed from the channel (Joystick's `uninstalled` event, a revoked token, or `rt.uninstall`): the
   * install's tokens are already deleted. Forget or hide the channel's data.
   */
  onUninstall?(channelId: string): void;
  /** Extra API routes (overlay data, etc.). */
  routes?(rt: Runtime<S>): AnyElysia;
  /**
   * The first part of the bot's own public paths (e.g. "/overlay"), named in metrics and traces. Any other path is
   * counted as "other": a path can carry ids, so it's never recorded as it is.
   */
  pathGroups?: string[];
  /** Links in the control view, e.g. the channel's overlay. */
  links?(channelId: string): { label: string; url: string; help?: string }[];
};
