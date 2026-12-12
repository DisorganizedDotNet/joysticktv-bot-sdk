// The bot's links: the streamer's control page and the overlay, asked for in chat and sent only by whisper (Joystick
// drops public bot messages that link to a domain it hasn't allowed). Chat only ever hears where to find one.
import type { Chat } from "../joystick/events";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Messages } from "./messages";
import type { Cooldowns } from "./safety/limits";
import type { SettingsSchema } from "./settings";
import type { Tuning } from "./tuning";
import { overlaySizeText, type BotDefinition, type Runtime } from "./types";

/** Joystick's scope for whispers: without it, a whispered reply goes to chat instead. */
export const WHISPER_SCOPE = "chat:whisper:write";

/** Whether the channel's install may whisper. */
export const hasWhisper = (rt: Runtime<any>, channelId: string) => !!rt.store.channels.find(channelId)?.scope?.split(/\s+/).includes(WHISPER_SCOPE);

/** Ordinary chat everyone can see. Anything else (Joystick's `visibility`) must never be answered in public. */
export const isPublic = (chat: Chat) => chat.visibility === "public";

export type Links = ReturnType<typeof createLinks>;

export function createLinks<S extends SettingsSchema>(o: {
  def: BotDefinition<S, any>;
  rt: Runtime<S>;
  log: Logger;
  messages: Messages;
  tuning: Tuning;
  /** Shared with commands, so resetting cooldowns in a test resets both. */
  cooldowns: Cooldowns;
  /** The channel's control link, or null when web control is off. */
  controlLink?(channelId: string): string | null;
}) {
  const { def, rt, cooldowns } = o;
  const log = sdkLog(o.log, "link");
  const m = o.messages;
  const t = o.tuning;

  /**
   * Sends a link only by whisper (Joystick drops public bot messages that link to a domain it hasn't allowed). Without
   * the whisper permission, or if the whisper fails, `elsewhere` (where to find it, never the link) goes to chat instead.
   */
  function whisperLink(chat: Chat, what: string, text: string, elsewhere: string) {
    const ch = chat.channelId;
    const fields = { channel: ch, link: what };
    const hint = () => isPublic(chat) && rt.say(ch, elsewhere, "command", undefined, { evenIfPaused: true });
    if (!hasWhisper(rt, ch)) return log.info("held", "no whisper permission: said where to find the link instead", fields), void hint();
    rt.whisper(ch, chat.username, text).then(
      (ok) =>
        void (ok
          ? log.info("sent", "link whispered", fields)
          : (log.warn("refused", "Joystick refused the whisper: said where to find the link instead", fields), hint())),
      // Never logged: the text can hold a secret.
      () => void (log.warn("failed", "whisper failed: said where to find the link instead", fields), hint()),
    );
  }

  function sendControlLink(chat: Chat) {
    const ch = chat.channelId;
    const link = o.controlLink?.(ch) ?? null;
    if (!link) return log.info("held", "control link asked for, but web control is off", { channel: ch });
    // The link gives everything the streamer can do, so mods only get it if the streamer allows it.
    const allowed =
      chat.roles.streamer ||
      (chat.roles.mod && !rt.store.blocks.has(ch, chat.username) && (rt.settingsFor(ch) as Record<string, unknown>).modsGetControlLink === true);
    if (!allowed) return log.info("held", "control link not sent: the asker may not have it", { channel: ch });
    if (cooldowns.hit(`${ch}:control-link:${chat.username.toLowerCase()}`, t.linkResendSeconds)) return;
    const name = def.info.name;
    whisperLink(chat, "control", m.controlLink({ name, url: link }), chat.roles.streamer ? m.controlLinkElsewhereStreamer({ name }) : m.controlLinkElsewhereMod({ name }));
  }

  function sendOverlayLink(chat: Chat) {
    const ch = chat.channelId;
    if (!chat.roles.mod || rt.store.blocks.has(ch, chat.username)) return;
    const url = def.overlayUrl?.(ch);
    if (!url || cooldowns.hit(`${ch}:overlay-link:${chat.username.toLowerCase()}`, t.linkResendSeconds)) return;
    const name = def.info.name;
    const sized = typeof def.overlaySize === "function" ? def.overlaySize(ch) : def.overlaySize;
    const size = sized ? overlaySizeText(sized) : "";
    whisperLink(chat, "overlay", m.overlayLink({ name, url, size }), m.overlayLinkElsewhere({ name, asker: chat.roles.streamer ? "streamer" : "mod" }));
    const extra = def.overlayNote?.(ch);
    if (extra && hasWhisper(rt, ch)) void rt.whisper(ch, chat.username, extra);
  }

  return { sendControlLink, sendOverlayLink };
}
