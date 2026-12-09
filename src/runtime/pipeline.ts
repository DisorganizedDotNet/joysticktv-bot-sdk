import { overlaySizeText } from "./types";
import { parseChat, parseChatEdit, parsePresence, parseStreamEvent, parseTip, type Chat, type Roles } from "../joystick/events";
import { Cooldowns, WindowLimiter } from "./safety/limits";
import { usernameShaped, ViewerInput } from "./safety/safe-text";
import { defaultReply, parseArgs, usage, type ReplyMode, type VerbSpec } from "./commands";
import { safeErrorHook, type ErrorHook } from "../telemetry/errors";
import { createLogger, type Logger } from "../telemetry/log";
import { createMetrics, type CommandOutcome, type Metrics } from "../telemetry/metrics";
import { withSpan } from "../telemetry/tracing";
import type { SettingsSchema } from "./settings";
import type { BotDefinition, Role, Runtime } from "./types";

export const WHISPER_SCOPE = "chat:whisper:write";
/** Seconds a viewer waits between `!<word> help` (or an unknown verb, which answers with help). */
export const HELP_COOLDOWN = 30;
/** Longest whisper or chat line the help reply sends at once; longer help goes out in parts. */
const HELP_CHUNK = 400;
/** Each mod may run each command at most this often per minute. */
export const MOD_COMMANDS_PER_MINUTE = 20;

const hasRole = (roles: Roles, who: Role) =>
  who === "everyone" ||
  (who === "subscribers" && (roles.subscriber || roles.mod)) ||
  (who === "mods" && roles.mod) ||
  (who === "streamer" && roles.streamer);

/**
 * Turns gateway events into bot calls, applying every protection in order:
 * dedupe by event id → drop bots → blocked → paused → role → viewer cooldown → channel limit → channel cooldown → handler.
 */
export function createPipeline<S extends SettingsSchema>(
  def: BotDefinition<S, any>,
  rt: Runtime<S>,
  log: Logger = createLogger(def.info.slug),
  metrics: Metrics = createMetrics(def.info.slug),
  onError: ErrorHook = safeErrorHook(def.onError),
) {
  const cooldowns = new Cooldowns(rt.clock);
  const channelLimit = new WindowLimiter(60_000, rt.clock);
  const modLimit = new WindowLimiter(60_000, rt.clock);
  const word = def.info.command.toLowerCase();
  const bang = `!${word}`;
  const verbs = def.commands.verbs as Record<string, VerbSpec>;
  const handlers = def.handlers as Record<string, (ctx: any, args: any) => void | Promise<void>>;
  const helpSpec: VerbSpec = { what: "Lists the commands", reply: "whisper", cooldown: HELP_COOLDOWN };

  // Counts since the last heartbeat (see `takeStats`): numbers only.
  const blank = () => ({ gateway_errors: 0, tips: 0, tips_dup: 0, tips_test: 0, chats: 0, chats_dup: 0, chats_not_public: 0, chat_edits: 0, commands: 0, presence: 0, stream_events: 0, unknown_events: 0, handler_errors: 0 });
  let stats = blank();

  // `where` is a handler name (onTip, onChat…) or a command the bot defines (never free chat text).
  const fail = (where: string, channelId: string) => (e: unknown) => {
    stats.handler_errors++;
    metrics.handlerError(where);
    log.error("handler.failed", `${where} failed`, { channel: channelId, where }, e);
    onError(e, { where, channelId });
  };

  /** Runs a bot's handler in its own span, timed. A handler that throws (now or later, if it's async) is caught here. */
  function run(where: string, channelId: string, fn: () => void | Promise<void>) {
    const started = performance.now();
    const timed = () => metrics.handler(where, (performance.now() - started) / 1000);
    try {
      const r = withSpan("bot.handler", { "bot.handler": where, "joystick.channel.id": channelId }, () => fn());
      if (r instanceof Promise) r.then(timed, (e) => (timed(), fail(where, channelId)(e)));
      else timed();
    } catch (e) {
      timed();
      fail(where, channelId)(e);
    }
  }

  function controlLink(chat: Chat) {
    // The link gives everything the streamer can do, so mods only get it if the streamer allows it.
    const allowed =
      chat.roles.streamer ||
      (chat.roles.mod &&
        !rt.store.blocks.has(chat.channelId, chat.username) &&
        (rt.settingsFor(chat.channelId) as Record<string, unknown>).modsGetControlLink === true);
    // One line per use (no names, never the link), so a missing whisper can be traced in the logs.
    const note = (step: string) => log.info("control.command", step, { channel: chat.channelId });
    const said = (step: string) => (note(step), void hint());
    if (!allowed) return note(`refused (streamer=${chat.roles.streamer}, mod=${chat.roles.mod})`);
    if (cooldowns.hit(`${chat.channelId}:control`, 30)) return note("ignored (asked again within 30s)");
    // The link goes out only as a private whisper (through Joystick's REST API). Joystick refuses public bot messages
    // that link to a domain it hasn't allowed, so the public reply never carries a link: without the whisper permission,
    // or if the whisper fails, it says where to get the link instead (approving the bot again on its own page shows it).
    const hint = () =>
      isPublic(chat) &&
      rt.say(
        chat.channelId,
        chat.roles.streamer
          ? `🔒 Your ${def.info.name} control page: in Joystick's Bot Marketplace open ${def.info.name}, press About Bot, then "Install on Joystick.tv" and approve. The page after that shows your private control link.`
          : `🔒 Ask the streamer for the ${def.info.name} control link: it's on their control page and install page.`,
        "command",
        undefined,
        { evenIfPaused: true },
      );
    const row = rt.store.channels.get(chat.channelId);
    if (!row.scope?.split(/\s+/).includes(WHISPER_SCOPE)) return said("no whisper permission: posted the hint");
    const text = `🔒 ${def.info.name} control page: ${rt.controlUrl(row.controlSecret)}`;
    note("whispering the link");
    rt.joystickApi(chat.channelId, "POST", "/chat/whispers", { username: chat.username, text }).then((r) => note(`whisper answered ${JSON.stringify({ sent: (r as any)?.sent })}`)).catch((e) => {
      // Never log the text: it holds the secret.
      // Only the message, with the secret cut out: the error's other fields (e.g. the response body) aren't logged.
      log.error("control.whisper_failed", "control-link whisper failed", {
        channel: chat.channelId,
        detail: e instanceof Error ? e.message.replaceAll(row.controlSecret, "…") : "error",
      });
      hint();
    });
  }

  const hasWhisper = (channelId: string) => !!rt.store.channels.find(channelId)?.scope?.split(/\s+/).includes(WHISPER_SCOPE);

  /**
   * Whispers each text to whoever asked, one after another so they arrive in order; any Joystick refuses goes to chat
   * instead. Without the whisper permission everything goes to chat right away, so it keeps its place in order.
   * With `allowChat` false (the message asked wasn't public) nothing ever falls back to chat: it's dropped instead.
   */
  function whisperOrChat(channelId: string, username: string, allowChat: boolean, ...texts: string[]) {
    const toChat = (text: string) => void (allowChat && rt.say(channelId, text, "command"));
    if (!hasWhisper(channelId)) return texts.forEach(toChat);
    void (async () => {
      for (const text of texts) if (!(await rt.whisper(channelId, username, text))) toChat(text);
    })();
  }

  function overlayLink(chat: Chat) {
    const ch = chat.channelId;
    if (!chat.roles.mod || rt.store.blocks.has(ch, chat.username)) return;
    const url = def.overlayUrl?.(ch);
    if (!url || cooldowns.hit(`${ch}:overlay:${chat.username.toLowerCase()}`, 30)) return;
    // Like the control link: never in public chat (Joystick drops bot messages that carry links), so say where it is instead.
    const hint = () =>
      isPublic(chat) &&
      rt.say(ch, `🖥️ The ${def.info.name} overlay link is on ${chat.roles.streamer ? "your" : "the streamer's"} control page (${bang} control).`, "command", undefined, { evenIfPaused: true });
    if (!hasWhisper(ch)) return void hint();
    const size = def.overlaySize ? `, ${overlaySizeText(def.overlaySize)}` : "";
    const note = def.overlayNote?.(ch);
    void rt.whisper(ch, chat.username, `🖥️ ${def.info.name} overlay for OBS (Browser Source${size}): ${url}`).then((ok) => {
      if (!ok) return void hint();
      if (note) void rt.whisper(ch, chat.username, note);
    });
  }

  /** The commands this person can use, as `!word verb args` in chat style, then the bot's `about` intro. */
  function helpText(chat: Chat): string[] {
    const can = (v: VerbSpec) => hasRole(chat.roles, v.who ?? "everyone");
    const settings = rt.settingsFor(chat.channelId) as Record<string, unknown>;
    const { status, ...rest } = verbs;
    const lines = [
      ...(status && can(status) ? [bang] : []),
      `${bang} help`,
      ...Object.entries(rest)
        .filter(([, v]) => can(v))
        .map(([verb, v]) => usage(word, verb, v, "chat")),
    ];
    if (chat.roles.mod && def.commands.overlay) lines.push(`${bang} overlay`);
    if (chat.roles.streamer || (chat.roles.mod && settings.modsGetControlLink === true)) lines.push(`${bang} control`);
    const about = def.about?.(rt.channel(chat.channelId));
    const head = `${def.info.emoji} ${about ? `${about} ` : ""}Commands: `;
    const out: string[] = [];
    let cur = head;
    for (const l of lines) {
      const next = cur === head ? cur + l : `${cur} · ${l}`;
      if (next.length > HELP_CHUNK && cur !== head) (out.push(cur), (cur = `${def.info.emoji} ${l}`));
      else cur = next;
    }
    out.push(cur);
    return out;
  }

  /** Ordinary chat everyone can see. Anything else (Joystick's `visibility`) must never be answered in public. */
  const isPublic = (chat: Chat) => chat.visibility === "public";
  const visibilityLogged = new Map<string, number>();

  function handleChat(chat: Chat) {
    if (!isPublic(chat)) {
      stats.chats_not_public++;
      // Joystick doesn't document the values: the first few of each are logged (the value only), so they can be learned.
      const n = visibilityLogged.get(chat.visibility) ?? 0;
      if (n < 3 && visibilityLogged.size < 20) {
        visibilityLogged.set(chat.visibility, n + 1);
        log.info("chat.visibility", "chat message that isn't public", { channel: chat.channelId, visibility: chat.visibility.slice(0, 40) });
      }
    }
    // Whose channel this is, so whoever runs the bot can tell channels apart. Joystick names the streamer on chat messages.
    const owner = chat.streamer ? usernameShaped(chat.streamer) : null;
    if (owner) {
      try {
        rt.store.channels.noteStreamer(chat.channelId, owner);
      } catch (e) {
        log.warn("channel.streamer_save_failed", "couldn't save the streamer name", { channel: chat.channelId }, e);
      }
    }
    if (chat.roles.bot) {
      const onBotChat = def.onBotChat;
      if (onBotChat) run("onBotChat", chat.channelId, () => onBotChat(rt.channel(chat.channelId), chat));
      return;
    }
    const onChat = def.onChat;
    if (onChat && !rt.store.blocks.has(chat.channelId, chat.username)) run("onChat", chat.channelId, () => onChat(rt.channel(chat.channelId), chat));
    const [first = "", ...rest] = chat.text.trim().split(/\s+/);
    if (first.toLowerCase() !== bang) return;
    const asked = rest[0]?.toLowerCase();

    // Built-in verbs that answer even while the bot is paused: links go out by whisper only.
    if (asked === "control") return controlLink(chat);
    if (asked === "overlay" && def.commands.overlay) return overlayLink(chat);

    // The bare word is `status`; anything the bot doesn't know answers with help (so a typo shows the commands).
    let verb = asked === undefined ? "status" : asked;
    let spec: VerbSpec | undefined = verb === "status" && asked !== undefined ? undefined : Object.hasOwn(verbs, verb) ? verbs[verb] : undefined;
    if (!spec) (verb = "help"), (spec = helpSpec);
    const tokens = asked === undefined || verb === "help" ? [] : rest.slice(1);

    const ch = chat.channelId;
    const user = chat.username.toLowerCase();
    const privileged = chat.roles.mod;

    // `verb` is one of the bot's own verbs or "help" by now, never what the viewer typed.
    const outcome = (o: CommandOutcome) => metrics.command(verb, o);
    if (rt.store.blocks.has(ch, chat.username)) return outcome("blocked");
    if (rt.store.channels.get(ch).paused) return outcome("paused");
    if (!hasRole(chat.roles, spec.who ?? "everyone")) return outcome("not_allowed");

    const settings = rt.settingsFor(ch) as Record<string, unknown>;
    const key = `${ch}:${verb}`;
    // Mods skip viewer cooldowns, but a rogue or hijacked mod account still can't make the bot flood chat.
    if (privileged && !modLimit.allow(`${key}:${user}`, MOD_COMMANDS_PER_MINUTE)) return outcome("mod_limit");
    if (!privileged) {
      // Cooldown first, so one viewer spamming a command can't use up the whole channel's budget.
      const cooldown = Number(settings[`cooldown:${verb}`] ?? spec.cooldown ?? 0);
      if (cooldowns.hit(`${key}:${user}`, cooldown)) return outcome("cooldown");
      const perMinute = Number(settings.channelCommandsPerMinute ?? 20);
      if (spec.channelLimit !== false && !channelLimit.allow(ch, perMinute)) return outcome("channel_limit");
    }
    if (cooldowns.hit(`${key}:channel`, spec.channelCooldown ?? 0)) return outcome("cooldown");

    stats.commands++;
    // A command sent in a message that isn't public is never answered in public chat.
    const publicOk = isPublic(chat);
    const whisper = (text: string) => whisperOrChat(ch, chat.username, publicOk, text);
    if (verb === "help") return outcome("help"), whisperOrChat(ch, chat.username, publicOk, ...helpText(chat));

    const parsed = parseArgs(spec, tokens);
    if (!parsed) return outcome("bad_arguments"), whisper(`${def.info.emoji} Usage: ${usage(word, verb, spec, "chat")}`);
    outcome("ran");

    const base = rt.channel(ch);
    const mode: ReplyMode = defaultReply(verb, spec) ?? "whisper";
    const handler = handlers[verb]!;
    run(`${bang} ${verb}`, ch, () =>
      handler(
        {
          ...base,
          user: { username: chat.username, roles: chat.roles },
          args: tokens.map((a) => new ViewerInput(a)),
          reply: (text: string) => (mode === "chat" && publicOk ? base.say(text, "command") : whisper(text)),
          fail: whisper,
        },
        parsed,
      ),
    );
  }

  // Log the SHAPE of the first few tips and other events (field names and value types, never values): which fields
  // Joystick sends, without a username or tip message ever reaching the logs.
  const shape = (v: unknown, depth = 0): unknown => {
    if (v === null || v === undefined) return v;
    if (Array.isArray(v)) return depth > 3 ? "array" : v.slice(0, 3).map((x) => shape(x, depth + 1));
    if (typeof v === "object") return depth > 3 ? "object" : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
    if (typeof v === "string") return `string(${v.length})`;
    return typeof v;
  };
  const describe = (ev: any) => ({ type: ev.type ?? ev.event, text: shape(ev.text), data: shape(ev.data ?? ev.metadata) });
  let rawTipsLogged = 0;
  const rawLogged = new Map<string, number>();
  const logRaw = (type: string, ev: any) => {
    if (!rt.config.logRawTips) return;
    const n = rawLogged.get(type) ?? 0;
    if (n >= 3) return;
    rawLogged.set(type, n + 1);
    log.info("event.shape", `${type} event shape`, { type, shape: describe(ev) });
  };

  return {
    /** Joystick's stream status changed without a start or end event the bot heard (see onLiveStatus). */
    liveStatus(channelId: string, live: boolean) {
      const onLiveStatus = def.onLiveStatus;
      if (onLiveStatus) run("onLiveStatus", channelId, () => onLiveStatus(rt.channel(channelId), live));
    },
    handleEvent(ev: any) {
      const tip = parseTip(ev);
      if (tip && rawTipsLogged < 5 && rt.config.logRawTips) {
        rawTipsLogged++;
        log.info("event.shape", "tip event shape", { type: "tip", shape: describe(ev) });
      }
      if (tip) {
        if (!rt.store.seen(tip.eventId)) return void (stats.tips_dup++, metrics.duplicate("tipped"));
        metrics.event("tipped");
        // A test tip moved no tokens: it never counts, it only reaches bots that show it (onTestTip).
        if (tip.test) {
          stats.tips_test++;
          const onTestTip = def.onTestTip;
          if (onTestTip) run("onTestTip", tip.channelId, () => onTestTip(rt.channel(tip.channelId), tip));
          return;
        }
        stats.tips++;
        const onTip = def.onTip;
        if (!onTip) return;
        // A blocked viewer's tip is dropped like their chat, so the bot never counts or names them on stream.
        // Bots that must still count the purchase (e.g. stock of a limited item) opt in and get `blocked: true`.
        const blocked = rt.store.blocks.has(tip.channelId, tip.username);
        if (blocked && !def.receiveBlockedTips) return;
        run("onTip", tip.channelId, () => onTip(rt.channel(tip.channelId), blocked ? { ...tip, blocked } : tip));
        return;
      }
      const chat = parseChat(ev);
      if (chat) {
        // A message delivered twice (two connections, or a replay after a reconnect) must not run a command twice.
        if (!rt.store.seen(chat.eventId)) return void (stats.chats_dup++, metrics.duplicate("new_message"));
        stats.chats++;
        metrics.event("new_message");
        return handleChat(chat);
      }

      const edit = parseChatEdit(ev);
      if (edit) {
        stats.chat_edits++;
        metrics.event("edit_message");
        logRaw("edit_message", ev);
        // An edit never runs a command: a bot acts on what was first sent. Bots that keep viewer text can follow edits.
        const onChatEdit = def.onChatEdit;
        if (onChatEdit && !edit.roles.bot && !rt.store.blocks.has(edit.channelId, edit.username))
          run("onChatEdit", edit.channelId, () => onChatEdit(rt.channel(edit.channelId), edit));
        return;
      }

      const presence = parsePresence(ev);
      if (presence) {
        stats.presence++;
        metrics.event(presence.joined ? "enter_stream" : "leave_stream");
        logRaw(presence.joined ? "enter_stream" : "leave_stream", ev);
        const onPresence = def.onPresence;
        if (onPresence) run("onPresence", presence.channelId, () => onPresence(rt.channel(presence.channelId), presence));
        return;
      }

      const other = parseStreamEvent(ev);
      if (other) {
        logRaw(other.type, ev);
        if (!rt.store.seen(other.eventId)) return void metrics.duplicate(other.type);
        stats.stream_events++;
        metrics.event(other.type);
        const onStreamEvent = def.onStreamEvent;
        if (onStreamEvent) run("onStreamEvent", other.channelId, () => onStreamEvent(rt.channel(other.channelId), other));
        return;
      }
      stats.unknown_events++;
      metrics.event("unknown");
    },
    /** Joystick refused an action (counted for the heartbeat; the gateway logs the reason). */
    countGatewayError() {
      stats.gateway_errors++;
    },
    /** Event and error counts since the last call, then starts counting again (for the heartbeat log line). */
    takeStats() {
      const out = stats;
      stats = blank();
      return out;
    },
    /** For tests. */
    resetCooldowns: () => cooldowns.clear(),
  };
}
