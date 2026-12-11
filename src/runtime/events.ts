// Every event from Joystick (or a test), in one place: a stream start or end updates the channel's live status first,
// an uninstall removes the install, and the rest go to the part of the bot that handles them, one trace per event.
import { eventShape, eventType, liveChange, parseChat, parseChatEdit, parsePresence, parseStreamEvent, parseTip, parseUninstall } from "../joystick/events";
import type { ErrorHook } from "../telemetry/errors";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import { withSpan } from "../telemetry/tracing";
import type { Handlers } from "./handlers";
import type { SettingsSchema } from "./settings";
import type { Stats } from "./stats";
import type { StreamSession } from "./streams";
import type { Tips } from "./tips";
import type { BotDefinition, Runtime } from "./types";

export type Events = ReturnType<typeof createEvents>;

export function createEvents<S extends SettingsSchema>(o: {
  def: BotDefinition<S, any>;
  rt: Runtime<S>;
  log: Logger;
  metrics: Metrics;
  onError: ErrorHook;
  handlers: Handlers;
  stats: Stats;
  tips: Tips;
  /** Who is in each channel (see `rt.presence`): arrivals, leaves, and chat or tips as signs they're still here. */
  presence: { enter(channelId: string, username: string): number; leave(channelId: string, username: string): number | null; seen(channelId: string, username: string): void };
  handleChat(chat: NonNullable<ReturnType<typeof parseChat>>): void;
  /** The streamer removed the bot: Joystick sends this on the connection that is about to stop working. */
  uninstalled(channelId: string): void;
  /** A stream start or end event: the channel's live status, and its stream (`undefined` when it changes nothing). */
  liveChanged(channelId: string, live: boolean): { started?: StreamSession; ended?: StreamSession } | undefined;
}) {
  const { def, rt, metrics, onError, handlers, stats, tips } = o;
  const log = sdkLog(o.log, "event");
  /**
   * Presence is kept on a best-effort basis: a busy database must never stop a tip being taken in or a command running.
   * What couldn't be written is caught up by the next sign (or goes stale).
   */
  const maybe = <T,>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  /** A stream ended and/or started (see rt.streams): the bot's hooks, ended first. */
  function streamChange(channelId: string, change: { started?: StreamSession; ended?: StreamSession }) {
    const { onStreamStart, onStreamEnd } = def;
    const { started, ended } = change;
    if (ended && onStreamEnd) handlers.run("onStreamEnd", channelId, () => onStreamEnd(rt.channel(channelId), ended));
    if (started && onStreamStart) handlers.run("onStreamStart", channelId, () => onStreamStart(rt.channel(channelId), started));
  }

  /** One event, once its trace has started. */
  function route(ev: any) {
    // Every event, with its fields' names and types (never their values): what Joystick sends, as it arrives.
    const type = eventType(ev);
    log.debug("received", `received ${type}`, { type, ...(ev?.channel_id != null ? { channel: String(ev.channel_id) } : {}), shape: eventShape(ev) });
    // A tip is a sign the tipper is still here.
    const tipper = parseTip(ev);
    if (tipper && !tipper.test) maybe(() => o.presence.seen(tipper.channelId, tipper.username), undefined);
    if (tips.receive(ev)) return;

    const chat = parseChat(ev);
    if (chat) {
      // A message delivered twice (two connections, or a replay after a reconnect) must not run a command twice.
      if (!rt.store.seen(chat.eventId)) return void (stats.add("chats_dup"), metrics.duplicate("new_message"));
      stats.add("chats");
      metrics.event("new_message");
      tips.noteLine(chat);
      maybe(() => o.presence.seen(chat.channelId, chat.username), undefined); // chatting is a sign they're still here
      return o.handleChat(chat);
    }

    const edit = parseChatEdit(ev);
    if (edit) {
      stats.add("chat_edits");
      metrics.event("edit_message");
      // An edit never runs a command: a bot acts on what was first sent. Bots that keep viewer text can follow edits.
      const onChatEdit = def.onChatEdit;
      if (onChatEdit && !edit.roles.bot && !rt.store.blocks.has(edit.channelId, edit.username))
        handlers.run("onChatEdit", edit.channelId, () => onChatEdit(rt.channel(edit.channelId), edit));
      return;
    }

    const presence = parsePresence(ev);
    if (presence) {
      stats.add("presence");
      metrics.event(presence.joined ? "enter_stream" : "leave_stream");
      presence.since = maybe(() => (presence.joined ? o.presence.enter(presence.channelId, presence.username) : o.presence.leave(presence.channelId, presence.username)), null);
      const onPresence = def.onPresence;
      if (onPresence) handlers.run("onPresence", presence.channelId, () => onPresence(rt.channel(presence.channelId), presence));
      return;
    }

    const other = parseStreamEvent(ev);
    if (other) {
      if (!rt.store.seen(other.eventId)) return void metrics.duplicate(other.type);
      stats.add("stream_events");
      metrics.event(other.type);
      const onStreamEvent = def.onStreamEvent;
      if (onStreamEvent) handlers.run("onStreamEvent", other.channelId, () => onStreamEvent(rt.channel(other.channelId), other));
      return;
    }
    stats.add("unknown_events");
    metrics.event("unknown");
  }

  return {
    streamChange,
    /** Joystick's stream status changed without a start or end event the bot heard (see onLiveStatus). */
    liveStatus(channelId: string, live: boolean) {
      const onLiveStatus = def.onLiveStatus;
      if (onLiveStatus) handlers.run("onLiveStatus", channelId, () => onLiveStatus(rt.channel(channelId), live));
    },
    /** Every event, from the gateway or a test. */
    handleEvent(ev: any) {
      const gone = parseUninstall(ev);
      if (gone) return o.uninstalled(gone.channelId);
      const se = parseStreamEvent(ev);
      const live = se ? liveChange(se.type) : undefined;
      if (se && live !== undefined) {
        // A repeat of an event changes nothing (a second start within minutes is the same stream; a second end finds
        // none open), so this needs no deduplication of its own.
        const change = o.liveChanged(se.channelId, live);
        if (change) streamChange(se.channelId, change);
      }
      // One trace per event: what the bot does about it (its handler, database writes, calls to Joystick) hangs off this.
      try {
        withSpan(
          "joystick.event",
          {
            "joystick.event.type": eventType(ev),
            ...(ev?.channel_id != null ? { "joystick.channel.id": String(ev.channel_id) } : {}),
            ...(typeof ev?.id === "string" ? { "joystick.event.id": ev.id } : {}),
          },
          () => route(ev),
        );
      } catch (e) {
        // Not a bot's handler (those are caught where they run): the SDK itself failed on this event, such as the
        // database refusing a write. Said once, with the channel, and passed to the error hook like any other.
        const channelId = ev?.channel_id != null ? String(ev.channel_id) : undefined;
        log.error("failed", "an event couldn't be handled", { ...(channelId ? { channel: channelId } : {}), type: eventType(ev) }, e);
        onError(e, { where: "event", ...(channelId ? { channelId } : {}) });
      }
    },
  };
}
