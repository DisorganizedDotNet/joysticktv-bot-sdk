import { sdkLog, type Logger, type SdkLog } from "../telemetry/log";

export type MessageKind = "tip" | "command" | "whisper";
/** `important`: never dropped when too many announcements are waiting (e.g. "Goal reached!"). */
export type Outgoing = { kind: MessageKind; text: string; to?: string; important?: boolean };

/** How long a message may wait for the socket (e.g. across a reconnect) before it's too stale to send. */
export const MAX_WAIT_MS = 2 * 60 * 1000;
/** Tip announcements waiting beyond this are dropped, oldest first. */
export const MAX_TIPS_WAITING = 15;
/** After the journal couldn't be written or read, how long it is left alone. */
export const JOURNAL_BUSY_MS = 5000;
/** How soon to try again when the socket wasn't ready. */
export const OUTBOX_RETRY_MS = 1000;

/** `row`: where the message is recorded in the journal while it waits (not set: it is only in memory). */
type Queued = { msg: Outgoing; at: number; row?: number };

/**
 * Where waiting messages are recorded so a restart doesn't lose them (the bot's database). `take` deletes a record
 * and says whether this caller was the one to delete it: a message is sent only by whoever took it, so two processes
 * on one database never both send it. Either call may throw (a busy database).
 */
export type Journal = {
  add(channelId: string, msg: Outgoing, at: number): number;
  /**
   * `channelId`, `msg` and `at` say which message the caller thinks the row holds. A row id can come round again (a
   * transaction that is rolled back gives its ids back), so a row is only taken, and only sent, if it still holds
   * that message.
   */
  take(row: number, channelId: string, msg: Outgoing, at: number): boolean;
};
export type JournalPause = { until: number; down?: boolean };

/** A message as the journal keeps it (the bot's `outgoing_messages` table). */
export type JournalRow = { id: number; kind: string; text: string; recipient: string | null; important: boolean | null; at: number };

/**
 * Records a message that a transaction is about to queue, so a restart after the commit still says it. Not recorded
 * (it then waits in memory only) if the journal can't take it: said here, and the message is still sent.
 */
export function recordOutgoing(journal: Journal, log: Logger | undefined, channelId: string, msg: Outgoing, at: number): number | undefined {
  try {
    return journal.add(channelId, msg, at);
  } catch (e) {
    log && sdkLog(log, "outbox").warn("journal_failed", "outgoing chat couldn't be recorded: it waits in memory only", { channel: channelId }, e);
    return undefined;
  }
}
export type OutboxOptions = {
  journal?: Journal;
  /**
   * After the journal fails it is left alone until `until`; `down` is whether that has been said. Pass one object to
   * every queue that writes to the same database, so one failure spares them all the wait and is reported once;
   * without it each queue keeps its own.
   */
  journalPause?: JournalPause;
  /** Whether a message for the channel could be sent right now. A message leaves the journal only when it can. */
  ready?: (channelId: string) => boolean;
  /** Timings and limits (the bot's tuning); any left out are the defaults above. */
  maxWaitMs?: number;
  maxTipsWaiting?: number;
  journalBusyMs?: number;
  retryMs?: number;
};

/**
 * Per-channel send queue: at most one message every `intervalMs` per channel.
 * Tip announcements and whispers jump ahead of command replies, and when more than `maxCommands`
 * command replies are waiting, the oldest are dropped so a spam burst can't flood chat.
 * `sendNow` returns false when it can't send yet (socket reconnecting): the message stays at the front and is
 * retried, until it has waited `MAX_WAIT_MS`.
 *
 * With a journal, every waiting message is also on disk, and is deleted there in the instant before it is sent. A
 * process that stops loses at most the one message it was sending; the rest go out after a restart if they are still
 * fresh enough. Sending is at most once: Joystick doesn't acknowledge chat, so a message is never sent again on a
 * guess.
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
    private o: OutboxOptions = {},
  ) {
    this.out = log && sdkLog(log, "outbox");
    this.pause = o.journalPause ?? { until: 0 };
  }

  private out?: SdkLog;
  private pause: JournalPause;
  /** Rows of messages that were dropped while the journal couldn't be touched: deleted as soon as it can be. */
  private leftBehind: { row: number; channelId: string; msg: Outgoing; at: number }[] = [];
  /** The journal just failed: leave it alone for a while, and say so the first time. */
  /** The journal took a write: if it was failing, say once that it works again. */
  private journalOk() {
    if (this.pause.down) this.out?.info("journal_recovered", "outgoing chat is being recorded again");
    this.pause.down = false;
  }
  private journalFailed(channelId: string, e: unknown) {
    this.pause.until = Date.now() + (this.o.journalBusyMs ?? JOURNAL_BUSY_MS);
    if (!this.pause.down) this.out?.warn("journal_failed", "outgoing chat couldn't be recorded or read back: until the database answers again it waits in memory only, and is lost if the bot stops before it is sent", { channel: channelId }, e);
    this.pause.down = true;
  }
  private leftTimer?: ReturnType<typeof setTimeout>;
  private leaveBehind(l: { row: number; channelId: string; msg: Outgoing; at: number }) {
    this.leftBehind.push(l);
    // Looked at again once the pause is over, whether or not anything else is queued by then.
    clearTimeout(this.leftTimer);
    this.leftTimer = setTimeout(() => this.clearLeftBehind(), Math.max(0, this.pause.until - Date.now()) + 50);
    (this.leftTimer as { unref?: () => void }).unref?.();
  }
  /** Deletes the rows of messages dropped while the journal was being left alone, so a restart can't send them. */
  private clearLeftBehind() {
    while (this.leftBehind.length && Date.now() >= this.pause.until) {
      const l = this.leftBehind[0]!;
      try {
        this.o.journal?.take(l.row, l.channelId, l.msg, l.at);
        this.journalOk();
        this.leftBehind.shift();
      } catch (e) {
        this.journalFailed(l.channelId, e);
      }
    }
    if (this.leftBehind.length) this.leaveBehind(this.leftBehind.pop()!);
  }
  /** Records a message in the journal. Not recorded (it waits in memory only) if the journal can't take it now. */
  private record(channelId: string, msg: Outgoing, at: number): number | undefined {
    if (!this.o.journal) return undefined;
    // After a failure, a few seconds without trying: a locked database makes every try wait out its whole timeout
    // with the event loop stopped, and chat matters more than its record.
    if (Date.now() < this.pause.until) return undefined;
    try {
      const row = this.o.journal.add(channelId, msg, at);
      this.journalOk();
      return row;
    } catch (e) {
      this.journalFailed(channelId, e);
      return undefined;
    }
  }
  /** A message that will never be sent: its record goes too. */
  private forget(channelId: string, item: Queued | undefined) {
    if (item?.row === undefined) return;
    // The message is gone from this queue. Its row must go too, or a restart in the next two minutes would read it back
    // and send it. If the journal is being left alone, or fails now, the row is remembered and deleted when it can be.
    const later = { row: item.row, channelId, msg: item.msg, at: item.at };
    if (Date.now() < this.pause.until) return this.leaveBehind(later);
    try {
      this.o.journal?.take(item.row, channelId, item.msg, item.at);
      this.journalOk();
    } catch (e) {
      this.journalFailed(channelId, e);
      this.leaveBehind(later);
    }
  }

  /**
   * Queues a message. `recorded`: it is already in the journal (written in the caller's own transaction, or read back
   * after a restart), under that row and with that queue time; nothing more is written for it.
   */
  /**
   * Queues what was waiting to go out for the channel when the bot last stopped (or when its connection was replaced),
   * as `read` gives it from the journal. A journal that can't be read is said here; the channel works without it.
   */
  restore(channelId: string, read: () => JournalRow[]) {
    let rows: JournalRow[];
    try {
      rows = read();
    } catch (e) {
      return this.out?.warn("restore_failed", "couldn't read back the chat that was waiting to go out", { channel: channelId }, e);
    }
    if (rows.length) this.out?.info("restored", `${rows.length} message(s) waiting to go out were picked up`, { channel: channelId, count: rows.length });
    for (const r of rows)
      this.enqueue(channelId, { kind: r.kind as Outgoing["kind"], text: r.text, ...(r.recipient ? { to: r.recipient } : {}), ...(r.important ? { important: true } : {}) }, { row: r.id, at: r.at });
  }
  enqueue(channelId: string, msg: Outgoing, recorded?: { row?: number; at: number }) {
    let q = this.queues.get(channelId);
    if (!q) this.queues.set(channelId, (q = []));
    const at = recorded?.at ?? Date.now();
    const item: Queued = { msg, at, row: recorded ? recorded.row : this.record(channelId, msg, at) };

    if (msg.kind === "command") {
      q.push(item);
      let waiting = q.filter((i) => i.msg.kind === "command").length;
      while (waiting-- > this.maxCommands) (this.forget(channelId, q.splice(q.findIndex((i) => i.msg.kind === "command"), 1)[0]), this.onDropped?.("too_many_commands", 1));
    } else {
      const firstCommand = q.findIndex((i) => i.msg.kind === "command");
      if (firstCommand === -1) q.push(item);
      else q.splice(firstCommand, 0, item);
      // A burst of tiny tips can't starve chat either: keep at most MAX_TIPS_WAITING announcements (whispers are never dropped).
      const droppable = (i: Queued) => i.msg.kind === "tip" && !i.msg.important;
      let tips = q.filter(droppable).length;
      while (tips-- > (this.o.maxTipsWaiting ?? MAX_TIPS_WAITING)) (this.forget(channelId, q.splice(q.findIndex(droppable), 1)[0]), this.onDropped?.("too_many_tips", 1));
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

  /** Forgets what is waiting, in memory only: what the journal holds stays there (for the next start). */
  clear() {
    clearTimeout(this.leftTimer);
    this.clearLeftBehind(); // one last try for rows of dropped messages (not while the journal is being left alone)
    clearTimeout(this.leftTimer);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.queues.clear();
  }

  private pump(channelId: string, retry = false) {
    if (this.timers.has(channelId)) return;
    const q = this.queues.get(channelId);
    if (!q?.length) return;
    const wait = retry ? (this.o.retryMs ?? OUTBOX_RETRY_MS) : Math.max(0, (this.lastSent.get(channelId) ?? 0) + this.intervalMs - Date.now());
    const timer = setTimeout(() => {
      this.timers.delete(channelId);
      this.clearLeftBehind();
      let stale = 0;
      while (q.length && Date.now() - q[0]!.at > (this.o.maxWaitMs ?? MAX_WAIT_MS)) (this.forget(channelId, q.shift()), stale++); // too stale to say now
      // Count only: a whisper's text can hold a control-page secret.
      if (stale) {
        this.onDropped?.("stale", stale);
        const fields = { channel: channelId, count: stale };
        const msg = "dropped messages that waited too long for the gateway";
        if (this.out) this.out.warn("message_dropped", msg, fields);
        else console.warn(JSON.stringify({ level: "warn", event: "outbox.message_dropped", ...fields, msg }));
      }
      const item = q[0];
      if (!item) return;
      // Nothing leaves the journal until it can actually be sent: while the socket is away, what waits stays on disk.
      if (this.o.ready && !this.o.ready(channelId)) return this.pump(channelId, true);
      if (item.row !== undefined) {
        // The database was busy a moment ago: every try waits out its whole timeout with everything else stopped, so
        // it isn't tried again straight away.
        if (Date.now() < this.pause.until) return this.pump(channelId, true);
        let mine: boolean;
        try {
          mine = this.o.journal!.take(item.row, channelId, item.msg, item.at);
          this.journalOk();
        } catch (e) {
          this.journalFailed(channelId, e);
          return this.pump(channelId, true); // the database is busy: try again later
        }
        item.row = undefined;
        if (!mine) {
          // Its record is gone: sent or dropped by another process on the same database, or its channel was removed.
          q.shift();
          return this.pump(channelId);
        }
      }
      q.shift();
      if (this.sendNow(channelId, item.msg) === false) {
        q.unshift(item); // in memory only from here: it was taken to be sent
        return this.pump(channelId, true);
      }
      this.lastSent.set(channelId, Date.now());
      // Never the text or the recipient: a whisper can hold a control-page secret.
      if (item.msg.kind === "whisper") this.out?.debug("whisper_sent", "whisper sent", { channel: channelId });
      else this.out?.debug("message_sent", "message sent", { channel: channelId, kind: item.msg.kind });
      this.pump(channelId);
    }, wait);
    this.timers.set(channelId, timer);
  }
}
