// What the bot says: chat goes to the channel's paced queue (the outbox), whispers go through Joystick's REST API, and
// chat queued inside a database transaction is held back until that transaction has committed.
import type { JoystickApi } from "../joystick/http";
import type { Database } from "bun:sqlite";
import type { Store } from "../storage/store";
import { sdkLog, type Logger } from "../telemetry/log";
import { WHISPER_SCOPE } from "./links";
import { recordOutgoing, type DropReason, type MessageKind, type Outgoing } from "./outbox";
import { chatSafe } from "./safety/safe-text";
import type { Sender } from "./types";

export type Send = ReturnType<typeof createSend>;

/**
 * Posts a queued message in its channel through Joystick's REST API, with that channel's own token: chat to
 * `/chat/messages`, a whisper to `/chat/whispers`. Joystick refuses an action on the bot's one gateway connection for
 * any channel but the one its token was installed on ("channel_id must be the channel this token was installed on"), so
 * the connection only brings events in, and every channel's chat goes out this way. A message Joystick refuses or that
 * fails is said as lost: it is not sent again (chat is at most once).
 */
export function restChat(api: () => JoystickApi, logger: Logger) {
  const log = sdkLog(logger, "send");
  // How Joystick says it posted chat (its `send_mode`, undocumented): said once per value, so it can be learned.
  const modes = new Set<string>();
  return (channelId: string, msg: Outgoing) => {
    const whisper = msg.kind === "whisper" && !!msg.to;
    const fields = { channel: channelId, kind: msg.kind };
    void api()<{ sent?: unknown; send_mode?: unknown } | null>(channelId, "POST", whisper ? "/chat/whispers" : "/chat/messages", whisper ? { username: msg.to, text: msg.text } : { text: msg.text }).then(
      (answer) => {
        if (answer?.sent === false) return void log.warn("message_lost", "Joystick didn't post a message", { ...fields, reason: "refused" });
        const mode = typeof answer?.send_mode === "string" ? answer.send_mode.slice(0, 40) : undefined;
        if (mode && !modes.has(mode) && modes.size < 10) (modes.add(mode), log.info("mode_received", `Joystick posted chat with send_mode "${mode}"`, { ...fields, send_mode: mode }));
      },
      // Never the text or the recipient: a whisper can hold a control-page secret.
      (e) => log.warn("message_lost", "a message couldn't be sent", { ...fields, reason: "failed", detail: e instanceof Error ? e.message.slice(0, 200) : "error" }),
    );
  };
}

/**
 * What happens to a message after it is queued, said under `send.*` by whoever owns the queues: sent (at debug), or
 * left unsent: lost when it waited too long for the connection, dropped when too many of its kind were waiting. Never
 * the text or the recipient: a whisper can hold a control-page secret.
 */
export function sendLog(logger: Logger) {
  const log = sdkLog(logger, "send");
  return {
    sent(channelId: string, kind: MessageKind) {
      if (kind === "whisper") log.debug("whisper_sent", "whisper sent", { channel: channelId });
      else log.debug("message_sent", "message sent", { channel: channelId, kind });
    },
    unsent(channelId: string, reason: DropReason, count: number) {
      if (reason === "stale") log.warn("message_lost", "messages waited too long for the connection and were not sent", { channel: channelId, count, reason });
      else log.debug("message_dropped", "too many messages were waiting: the oldest was not sent", { channel: channelId, count, reason });
    },
  };
}

export function createSend(o: {
  store: Store;
  /** The bot's database: chat queued inside one of its transactions waits for the commit. */
  db: { $client: Database };
  log: Logger;
  /** Hands a message to the channel's queue; false when the channel has no connection. */
  send(channelId: string, msg: Outgoing, recorded?: { row?: number; at: number }): boolean;
  /** Replaces the queues (tests): messages go here instead, still held back by transactions. */
  sender?: Sender;
  /** Joystick's REST API, for whispers. */
  api(): JoystickApi;
}) {
  const { store, db } = o;
  const log = sdkLog(o.log, "send");
  const journal = { add: (channelId: string, msg: Outgoing, at: number) => store.outgoing.add(channelId, msg, at), take: (row: number, channelId: string, msg: Outgoing, at: number) => store.outgoing.take(row, channelId, msg, at) };

  /** Hands a message to the channel's queue. `recorded`: it is already in the database (see below). */
  const queue = (channelId: string, msg: Outgoing, recorded?: { row?: number; at: number }) => {
    if (o.send(channelId, msg, recorded)) return;
    // Never log the text: it can carry viewer names, viewer text or a control secret.
    log.warn("message_lost", "the channel has no connection: a message was not sent", { channel: channelId, kind: msg.kind, reason: "no_connection" });
    if (recorded?.row !== undefined) {
      try {
        store.outgoing.take(recorded.row, channelId, msg, recorded.at);
      } catch {}
    }
  };
  const deliver: Sender = o.sender ?? ((channelId, msg) => queue(channelId, msg));

  // Chat queued while `atomically` runs is held back until the database work has committed, and dropped if it didn't.
  // One list per nested call: an inner one that succeeds hands its messages to the outer, which may still fail.
  //
  // Each such message is written to the database inside that same transaction. So "the tip was counted" and "its
  // thank-you is waiting to go out" are saved together or not at all: a bot that stops right after the commit still
  // says it after the restart, and one that rolls back says nothing.
  const held: (() => void)[][] = [];
  const sender: Sender = (channelId, msg) => {
    const current = held.at(-1);
    if (!current) return deliver(channelId, msg);
    if (o.sender) return void current.push(() => deliver(channelId, msg));
    const at = Date.now();
    const row = recordOutgoing(journal, o.log, channelId, msg, at);
    current.push(() => queue(channelId, msg, { row, at }));
  };

  /**
   * Runs `fn` in one database transaction, holding back the chat it queues. If it throws, nothing it wrote is kept and
   * nothing it said goes out, so it can be run again.
   *
   * The transaction takes the database's write lock at the start (BEGIN IMMEDIATE), so nothing else can write between
   * what `fn` reads and what it writes; a write through any other connection to the same file fails while it runs.
   * Called inside itself, and for a handler's own `db.transaction`, it nests as a savepoint.
   */
  function atomically(fn: () => void) {
    const mine: (() => void)[] = [];
    const outer = held.at(-1);
    held.push(mine);
    try {
      const tx = db.$client.transaction(fn);
      if (outer) tx();
      else tx.immediate();
    } finally {
      held.pop();
    }
    if (outer) return void outer.push(...mine);
    for (const send of mine) {
      try {
        send();
      } catch (e) {
        // The database work is committed: a message that couldn't be queued must not undo it or stop the others.
        log.error("queue_failed", "a chat message couldn't be queued", {}, e);
      }
    }
  }

  return {
    sender,
    atomically,
    /** Whispers through the REST API: Joystick refuses public bot messages that link to a domain it hasn't allowed, but delivers whispers. */
    async whisper(channelId: string, username: string, text: string): Promise<boolean> {
      if (!store.channels.find(channelId)?.scope?.split(/\s+/).includes(WHISPER_SCOPE)) return false;
      try {
        const answer = await o.api()<{ sent?: unknown } | null>(channelId, "POST", "/chat/whispers", { username, text: chatSafe(text) });
        // Joystick can accept the request and still not deliver the whisper. That is not "sent".
        if (answer?.sent === false) {
          log.warn("whisper_failed", "Joystick did not send the whisper", { channel: channelId, detail: "sent: false" });
          return false;
        }
        return true;
      } catch (e) {
        // Never log the text or the name: the text can hold a link or a secret.
        log.warn("whisper_failed", "whisper failed", { channel: channelId, detail: e instanceof Error ? e.message.slice(0, 200) : "error" });
        return false;
      }
    },
  };
}
