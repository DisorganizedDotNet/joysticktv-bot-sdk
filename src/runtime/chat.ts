// Chat: who said what, and which command it runs. Every command passes the protections in order (blocked → paused →
// role → mod limit or viewer cooldown → channel limit → channel cooldown) before its handler runs; with chat control,
// the streamer's control actions are commands too.
import type { Chat, Roles } from "../joystick/events";
import { sdkLog, type Logger } from "../telemetry/log";
import type { CommandOutcome, Metrics } from "../telemetry/metrics";
import { matchCommand, parseArgs, startsWithCommandWord, usage, type CommandDef, type CommandSpec, type Who } from "./commands";
import type { ControlCore } from "./control";
import type { Handlers } from "./handlers";
import { hasWhisper, isPublic, type Links } from "./links";
import type { Messages } from "./messages";
import { WindowLimiter, type Cooldowns } from "./safety/limits";
import { usernameShaped, ViewerInput } from "./safety/safe-text";
import type { SettingsSchema } from "./settings";
import type { Stats } from "./stats";
import type { Tuning } from "./tuning";
import type { BotDefinition, Runtime } from "./types";

const hasRole = (roles: Roles, who: Who) =>
  who === "everyone" ||
  (who === "subscribers" && (roles.subscriber || roles.mod)) ||
  (who === "mods" && roles.mod) ||
  (who === "streamer" && roles.streamer);

export type ChatControl = { core: ControlCore; chat?: { trigger: string; actions?: string[]; names?: Partial<Record<string, string>> } };

export function createChat<S extends SettingsSchema>(o: {
  def: BotDefinition<S, any>;
  rt: Runtime<S>;
  log: Logger;
  metrics: Metrics;
  handlers: Handlers;
  links: Links;
  stats: Stats;
  tuning: Tuning;
  messages: Messages;
  /** Shared with the links, so resetting cooldowns in a test resets both. */
  cooldowns: Cooldowns;
  /** Control, when the bot offers it: the core and its chat options. */
  control?: ChatControl;
}) {
  const { def, rt, metrics, handlers, links, stats, cooldowns } = o;
  const log = sdkLog(o.log, "chat");
  const t = o.tuning;
  const m = o.messages;
  // The command limits are per minute, as their settings say.
  const MINUTE = 60_000;
  const channelLimit = new WindowLimiter(MINUTE, rt.clock, t.limiterMaxKeys);
  const modLimit = new WindowLimiter(MINUTE, rt.clock, t.limiterMaxKeys);
  const commandHandlers = def.handlers as Record<string, (ctx: any, args: any) => void | Promise<void>>;
  /**
   * Everything a message can match: the bot's commands, and (with chat control) its control actions as
   * `<trigger> <word>` commands, under ids `control:<action>` that no bot command can take.
   */
  const chatControl = chatControlCommands();
  const spec: CommandSpec = { commands: { ...def.commands.commands, ...chatControl }, ...(def.commands.onUnmatched ? { onUnmatched: def.commands.onUnmatched } : {}) };
  const CONTROL = "control:";

  function chatControlCommands(): Record<string, CommandDef> {
    const chat = o.control?.chat;
    if (!chat) return {};
    const infos = o.control!.core.list();
    const names: Record<string, string> = { "settings.set": "set", ...(chat.names as Record<string, string> | undefined) };
    const ids = chat.actions ?? infos.filter((a) => a.id !== "view" && a.id !== "access.replace").map((a) => a.id);
    const out: Record<string, CommandDef> = {};
    for (const id of ids) {
      const info = infos.find((a) => a.id === id);
      if (!info) throw new Error(`control.chat.actions: there's no action "${id}"`);
      const chatWord = names[id] ?? id;
      if (!/^\S+$/.test(chatWord)) throw new Error(`control.chat.names: "${chatWord}" isn't one word`);
      const args = id === "settings.set" ? [{ name: "setting", kind: "word", optional: false }, { name: "value", kind: "text", optional: false }] : info.args;
      out[`${CONTROL}${id}`] = { trigger: `${chat.trigger} ${chatWord}`, what: info.what, args: args as CommandDef["args"], who: info.who === "mods" ? "mods" : "streamer", reply: "chat" };
    }
    for (const [id, c] of Object.entries(out)) {
      const clash = Object.entries(def.commands.commands as Record<string, CommandDef>).find(([, b]) => b.trigger.trim().toLowerCase().split(/\s+/).join(" ") === c.trigger.trim().toLowerCase().split(/\s+/).join(" "));
      if (clash) throw new Error(`control action "${id.slice(CONTROL.length)}" in chat ("${c.trigger}") clashes with command "${clash[0]}"`);
    }
    return out;
  }

  /**
   * Whispers each text to whoever asked, one after another so they arrive in order; any Joystick refuses goes to chat
   * instead. Without the whisper permission everything goes to chat right away, so it keeps its place in order.
   * With `allowChat` false (the message asked wasn't public) nothing ever falls back to chat: it's dropped instead.
   */
  function whisperOrChat(channelId: string, username: string, allowChat: boolean, texts: string[], evenIfPaused = false) {
    const toChat = (text: string) => void (allowChat && rt.say(channelId, text, "command", undefined, { evenIfPaused }));
    if (!hasWhisper(rt, channelId)) return texts.forEach(toChat);
    void (async () => {
      for (const text of texts) if (!(await rt.whisper(channelId, username, text))) toChat(text);
    })().catch(handlers.fail("reply", channelId)); // queueing chat can fail (a busy database): never an unhandled rejection
  }

  /** The commands this person can use, in chat style, after the bot's `about`, split to fit. */
  function helpText(chat: Chat): string[] {
    const lines = Object.values(spec.commands)
      .filter((c) => hasRole(chat.roles, c.who ?? "everyone"))
      .map((c) => usage(c, "chat"));
    const about = def.about?.(rt.channel(chat.channelId));
    const head = m.helpStart({ emoji: def.info.emoji, about });
    const out: string[] = [];
    let cur = head;
    for (const l of lines) {
      const next = cur === head ? cur + l : `${cur}${m.helpSeparator}${l}`;
      if (next.length > t.helpChunkChars && cur !== head) (out.push(cur), (cur = `${m.helpMore({ emoji: def.info.emoji })}${l}`));
      else cur = next;
    }
    out.push(cur);
    return out;
  }

  const visibilityLogged = new Map<string, number>();

  function handleChat(chat: Chat) {
    if (!isPublic(chat)) {
      stats.add("chats_not_public");
      // Joystick doesn't document the values: the first few of each are logged (the value only), so they can be learned.
      const n = visibilityLogged.get(chat.visibility) ?? 0;
      if (n < 3 && visibilityLogged.size < 20) {
        visibilityLogged.set(chat.visibility, n + 1);
        log.debug("private_received", "chat message that isn't public", { channel: chat.channelId, visibility: chat.visibility.slice(0, 40) });
      }
    }
    // Whose channel this is. Joystick names the streamer on new_message; the older ChatMessage shape names nobody and
    // only marks the streamer's own messages (author.isStreamer), so there it's the author of one of those.
    const owner = chat.streamer ? usernameShaped(chat.streamer) : chat.roles.streamer ? usernameShaped(chat.username) : null;
    if (owner) {
      try {
        rt.store.channels.noteStreamer(chat.channelId, owner);
      } catch (e) {
        log.warn("streamer_save_failed", "couldn't save the streamer name", { channel: chat.channelId }, e);
      }
    }
    if (chat.roles.bot) {
      const onBotChat = def.onBotChat;
      if (onBotChat) handlers.run("onBotChat", chat.channelId, () => onBotChat(rt.channel(chat.channelId), chat));
      return;
    }
    const onChat = def.onChat;
    if (onChat && !rt.store.blocks.has(chat.channelId, chat.username)) handlers.run("onChat", chat.channelId, () => onChat(rt.channel(chat.channelId), chat));

    // Which command, if any: the longest trigger the message starts with.
    let found = matchCommand(spec, chat.text);
    if (found) {
      const c = spec.commands[found.id]!;
      // Extra words after a trigger that takes none ("!points typo" matching "!points") are really an unknown command:
      // that goes to onUnmatched when the bot has one. Arguments that don't fit a command that takes some get its usage.
      if (spec.onUnmatched && found.tokens.length && !(c.args ?? []).length) found = null;
    }
    if (!found) {
      if (!spec.onUnmatched || !startsWithCommandWord(spec, chat.text)) return;
      found = { id: spec.onUnmatched, tokens: [] };
    }
    const id = found.id;
    const cmd = spec.commands[id]!;
    // Words after a command that takes none are just chat ("!lurk back later"): it runs as if they weren't there.
    const tokens = (cmd.args ?? []).length ? found.tokens : [];

    const ch = chat.channelId;
    const user = chat.username.toLowerCase();
    const privileged = chat.roles.mod;
    const isControl = id.startsWith(CONTROL);

    // `id` is one of the bot's own command ids (or a control action) by now, never what the viewer typed.
    const outcome = (x: CommandOutcome) => metrics.command(id, x);
    if (rt.store.blocks.has(ch, chat.username)) return outcome("blocked");
    // Control actions still work while paused: resuming is one of them.
    const paused = rt.store.channels.get(ch).paused;
    if (paused && !isControl && !cmd.whilePaused) return outcome("paused");
    if (!hasRole(chat.roles, cmd.who ?? "everyone")) return outcome("not_allowed");

    const settings = rt.settingsFor(ch) as Record<string, unknown>;
    const key = `${ch}:${id}`;
    // Mods skip viewer cooldowns, but a rogue or hijacked mod account still can't make the bot flood chat.
    if (privileged && !modLimit.allow(`${key}:${user}`, t.modCommandsPerMinute)) return outcome("mod_limit");
    if (!privileged) {
      // Cooldown first, so one viewer spamming a command can't use up the whole channel's budget.
      const cooldown = Number(settings[`cooldown:${id}`] ?? cmd.cooldown ?? 0);
      if (cooldowns.hit(`${key}:${user}`, cooldown)) return outcome("cooldown");
      const perMinute = Number(settings.channelCommandsPerMinute ?? t.commandsPerMinuteDefault);
      if (cmd.channelLimit !== false && !channelLimit.allow(ch, perMinute)) return outcome("channel_limit");
    }
    if (cooldowns.hit(`${key}:channel`, cmd.channelCooldown ?? 0)) return outcome("cooldown");

    stats.add("commands");
    // A command sent in a message that isn't public is never answered in public chat.
    const publicOk = isPublic(chat);
    const whisper = (text: string) => whisperOrChat(ch, chat.username, publicOk, [text], !!cmd.whilePaused || isControl);
    const parsed = parseArgs(cmd, tokens);
    if (!parsed) return outcome("bad_arguments"), whisper(m.usage({ emoji: def.info.emoji, line: usage(cmd, "chat") }));
    outcome("ran");
    log.debug("command_handled", "command run", { channel: ch, command: id });

    const base = rt.channel(ch);
    const reply = (text: string) =>
      cmd.reply === "chat" && publicOk ? void rt.say(ch, text, "command", undefined, { evenIfPaused: !!cmd.whilePaused }) : whisper(text);

    if (isControl) {
      const action = id.slice(CONTROL.length);
      const args = action === "settings.set" ? { values: { [String((parsed.setting as { raw: string }).raw)]: (parsed.value as { raw: string }).raw } } : parsed;
      const actor = { role: chat.roles.streamer ? "streamer" : "mod", name: chat.username, via: "chat" } as const;
      void o.control!.core.run(ch, actor, action, args, handlers.fail(`control ${action}`, ch)).then((r) => {
        const text = `${def.info.emoji} ${r.ok ? (r.message ?? m.control.done) : r.message}`;
        // Answered even while paused: pausing and resuming are control actions too.
        if (r.ok && cmd.reply === "chat" && publicOk) rt.say(ch, text, "command", undefined, { evenIfPaused: true });
        else whisper(text);
      }).catch(handlers.fail(`control ${action}`, ch));
      return;
    }

    const handler = commandHandlers[id]!;
    handlers.run(`command:${id}`, ch, () =>
      handler(
        {
          ...base,
          user: { username: chat.username, roles: chat.roles },
          args: tokens.map((a) => new ViewerInput(a)),
          reply,
          fail: whisper,
          help: () => whisperOrChat(ch, chat.username, publicOk, helpText(chat), !!cmd.whilePaused),
          sendOverlayLink: () => links.sendOverlayLink(chat),
          sendControlLink: () => links.sendControlLink(chat),
        },
        parsed,
      ),
    );
  }

  return { handleChat };
}
