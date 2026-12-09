import type { Logger } from "../telemetry/log";

export type MessageKind = "tip" | "command" | "whisper";
/** `important`: never dropped when too many announcements are waiting (e.g. "Goal reached!"). */
export type Outgoing = { kind: MessageKind; text: string; to?: string; important?: boolean };

/** How long a message may wait for the socket (e.g. across a reconnect) before it's too stale to send. */
export const MAX_WAIT_MS = 2 * 60 * 1000;
/** Tip announcements waiting beyond this are dropped, oldest first. */
export const MAX_TIPS_WAITING = 15;
/** How soon to try again when the socket wasn't ready. */
const RETRY_MS = 1000;

type Queued = { msg: Outgoing; at: number };

/**
 * Per-channel send queue: at most one message every `intervalMs` per channel.
 * Tip announcements and whispers jump ahead of command replies, and when more than `maxCommands`
 * command replies are waiting, the oldest are dropped so a spam burst can't flood chat.
 * `sendNow` returns false when it can't send yet (socket reconnecting): the message stays at the front and is
 * retried, until it has waited `MAX_WAIT_MS`.
 */
export class Outbox {
  private queues = new Map<string, Queued[]>();
  private lastSent = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private sendNow: (channelId: string, msg: Outgoing) => boolean | void,
    private intervalMs: number,
    private maxCommands: number,
    private log?: Logger,
    /** Told when messages are dropped without being sent. */
    private onDropped?: (reason: "stale" | "too_many_commands" | "too_many_tips", count: number) => void,
  ) {}

  enqueue(channelId: string, msg: Outgoing) {
    let q = this.queues.get(channelId);
    if (!q) this.queues.set(channelId, (q = []));
    const item = { msg, at: Date.now() };

    if (msg.kind === "command") {
      q.push(item);
      let waiting = q.filter((i) => i.msg.kind === "command").length;
      while (waiting-- > this.maxCommands) (q.splice(q.findIndex((i) => i.msg.kind === "command"), 1), this.onDropped?.("too_many_commands", 1));
    } else {
      const firstCommand = q.findIndex((i) => i.msg.kind === "command");
      if (firstCommand === -1) q.push(item);
      else q.splice(firstCommand, 0, item);
      // A burst of tiny tips can't starve chat either: keep at most MAX_TIPS_WAITING announcements (whispers are never dropped).
      const droppable = (i: Queued) => i.msg.kind === "tip" && !i.msg.important;
      let tips = q.filter(droppable).length;
      while (tips-- > MAX_TIPS_WAITING) (q.splice(q.findIndex(droppable), 1), this.onDropped?.("too_many_tips", 1));
    }
    this.pump(channelId);
  }

  /** Messages waiting to go out (for tests and debugging). */
  pending(channelId: string) {
    return (this.queues.get(channelId) ?? []).map((i) => i.msg.text);
  }

  /** The socket is ready again: send what's waiting now rather than at the next retry. */
  resume() {
    for (const [channelId, t] of this.timers) {
      clearTimeout(t);
      this.timers.delete(channelId);
    }
    for (const channelId of this.queues.keys()) this.pump(channelId);
  }

  /** Messages still waiting in every channel (shutdown lets these go out first). */
  get waiting() {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  clear() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.queues.clear();
  }

  private pump(channelId: string, retry = false) {
    if (this.timers.has(channelId)) return;
    const q = this.queues.get(channelId);
    if (!q?.length) return;
    const wait = retry ? RETRY_MS : Math.max(0, (this.lastSent.get(channelId) ?? 0) + this.intervalMs - Date.now());
    const timer = setTimeout(() => {
      this.timers.delete(channelId);
      let stale = 0;
      while (q.length && Date.now() - q[0]!.at > MAX_WAIT_MS) (q.shift(), stale++); // too stale to say now
      // Count only: a whisper's text can hold a control-page secret.
      if (stale) {
        this.onDropped?.("stale", stale);
        const fields = { channel: channelId, count: stale };
        const msg = "dropped messages that waited too long for the gateway";
        if (this.log) this.log.warn("outbox.dropped_stale", msg, fields);
        else console.warn(JSON.stringify({ level: "warn", event: "outbox.dropped_stale", ...fields, msg }));
      }
      const item = q.shift();
      if (!item) return;
      if (this.sendNow(channelId, item.msg) === false) {
        q.unshift(item);
        return this.pump(channelId, true);
      }
      this.lastSent.set(channelId, Date.now());
      this.pump(channelId);
    }, wait);
    this.timers.set(channelId, timer);
  }
}
