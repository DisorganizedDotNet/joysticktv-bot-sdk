// Tips: the money path. A tip the bot handles is stored before its handler runs, so from then on it is either
// handled or still waiting, never lost; a handler that fails is run again, and a tip that can't be stored yet is held
// in memory and tried every second. With `typedTipMessages`, a tip waits for the viewer's `!tip` chat line.
import { eventShape, isTipEvent, parseTip, type Chat, type Tip } from "../joystick/events";
import type { ErrorHook } from "../telemetry/errors";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Metrics } from "../telemetry/metrics";
import { withSpan } from "../telemetry/tracing";
import type { Handlers } from "./handlers";
import type { SettingsSchema } from "./settings";
import type { Stats } from "./stats";
import type { Tuning } from "./tuning";
import { NEVER } from "../storage/store";
import type { BotDefinition, Runtime, WaitingTip } from "./types";

export type Tips = ReturnType<typeof createTips>;

export function createTips<S extends SettingsSchema>(o: {
  def: BotDefinition<S, any>;
  rt: Runtime<S>;
  log: Logger;
  metrics: Metrics;
  onError: ErrorHook;
  handlers: Handlers;
  stats: Stats;
  tuning: Tuning;
  /**
   * Runs `fn` so that everything it writes to the database, and every chat message it queues, happens together or not
   * at all (`createBot` supplies it).
   */
  atomic: (fn: () => void) => void;
}) {
  const { def, rt, metrics, onError, handlers, stats, atomic } = o;
  const log = sdkLog(o.log, "tip");
  const t = o.tuning;

  /** How many times a tip's handler may be started: once, plus the bot's retries (a whole number from 0 to 5). */
  const retries = Number.isFinite(def.tipRetries) ? Math.floor(def.tipRetries as number) : t.tipRetryMs.length;
  const maxStarts = 1 + Math.max(0, Math.min(retries, t.tipRetryMs.length));
  /** Async tip handlers running in this process, by tip id: which run it is and the timer keeping its hold alive. */
  const runningTips = new Map<string, { run: number; since: number; timer: ReturnType<typeof setInterval> }>();
  /** Tips whose handler finished but whose row couldn't be removed yet (the database was busy): id → run. */
  const unfinished = new Map<string, number>();
  /** Runs that never reached the handler and couldn't be un-counted yet (the database was still busy): id → run. */
  const unstarted = new Map<string, number>();
  /** Tips the database couldn't take in yet, oldest first. Tried again every second; they do not survive a restart. */
  let parked: Tip[] = [];
  const warned = new Set<string>();
  const NO_HANDLER = "no handler for this event";
  const isThenable = (v: unknown): v is PromiseLike<unknown> => !!v && (typeof v === "object" || typeof v === "function") && typeof (v as any).then === "function";
  const errorText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  /** The database is locked by something else for longer than its timeout. Every further statement would wait as long. */
  const isBusy = (e: unknown) => /database is locked|SQLITE_BUSY/i.test(`${(e as { code?: unknown } | null)?.code ?? ""} ${errorText(e)}`);
  let busySaid = false;
  let failingSaidAt = 0;
  /**
   * Bookkeeping around a tip's handler (in timer and promise callbacks) must never throw out: an unhandled rejection
   * ends the process, taking every tip held in memory with it.
   */
  const guarded = (tip: Tip, what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      log.error("record_failed", `couldn't record ${what}`, { channel: tip.channelId, ...(tip.eventId ? { event_id: tip.eventId } : {}) }, e);
      onError(e, { where: "onTip", channelId: tip.channelId });
    }
  };

  /**
   * The tip's handler failed for good, or its last allowed run never reported back: say so loudly and keep the row.
   * False, and nothing said, if the tip was no longer run `run`'s to give up on (another process settled it).
   */
  function abandonTip(tip: Tip, id: string, run: number, o: { error?: string; nextAttemptAt?: number }, silent = false): boolean {
    if (!rt.store.pending.abandon(id, run, o)) return false;
    stats.add("tips_abandoned");
    metrics.abandoned("tipped");
    log.error(
      "handling_failed",
      silent
        ? "a tip's last allowed run never reported back (its process stopped, its handler never settled, or it couldn't be started): the tip is taken as NOT counted and is kept in pending_events"
        : "a tip's handler didn't finish in any of its runs: the tip was NOT counted and is kept in pending_events",
      { channel: tip.channelId, event_id: id, runs: run, amount: tip.amount },
    );
    onError(new Error(`a tip was given up on after ${run} run(s) of its handler`), { where: "onTip", channelId: tip.channelId });
    return true;
  }

  /**
   * Runs the bot's handler for a tip this process holds (`pendingId` is its row in pending_events; a tip without an
   * event id has none and gets one try). `start` is which run this is, from 1; everything this run records afterwards
   * is tied to that number, so a run that reports after another has taken over changes nothing.
   *
   * A handler that doesn't return a promise runs atomically, together with removing the row: what it wrote through
   * the bot's database and the chat it queued are undone if it throws, so running it again is safe. An async handler
   * can't be made atomic: it must be safe to run again by itself.
   */
  function deliverTip(tip: Tip, pendingId: string | undefined, start: number, receivedAt?: number) {
    const onTip = def.onTip!;
    const where = "onTip";
    const started = performance.now();
    const timed = () => metrics.handler(where, (performance.now() - started) / 1000);
    let entered = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    /** Stops keeping this run's hold alive. Only this run's: a newer run of the same tip keeps its own. */
    const release = () => {
      clearInterval(timer);
      if (pendingId && runningTips.get(pendingId)?.run === start) runningTips.delete(pendingId);
    };
    const lateResult = (what: string) =>
      log.warn("result_timed_out", `a tip's handler ${what} after its hold on the tip had ended (another run took it, or it was given up on): the tip may have been handled twice`, {
        channel: tip.channelId,
        event_id: pendingId,
        run: start,
      });
    const handled = () => log.debug("handled", "tip handled", { channel: tip.channelId, ...(tip.eventId ? { event_id: tip.eventId } : {}), amount: tip.amount, run: start });
    const succeeded = () => {
      timed();
      release();
      handled();
      if (!pendingId) return;
      try {
        if (!rt.store.pending.done(pendingId, start)) lateResult("finished");
      } catch (e) {
        // The handler's work is done but the row is still there. It is kept out of the retry pass and removed as soon
        // as the database allows. If the process stops first, the tip is run again at the next start.
        unfinished.set(pendingId, start);
        log.error("record_failed", "a tip was handled but couldn't be marked done: it is held and marked on the next pass", { channel: tip.channelId, event_id: pendingId }, e);
      }
    };
    const failed = (e: unknown) => {
      timed();
      release();
      if (pendingId && !entered) {
        // The handler never ran: the database couldn't be locked for it. That isn't one of the tip's runs.
        if (!warned.has(`not-started:${pendingId}`)) {
          warned.add(`not-started:${pendingId}`);
          log.warn("start_retrying", "a tip's handler couldn't be started (the database was busy); it will be started shortly", { channel: tip.channelId, event_id: pendingId }, e);
        }
        try {
          rt.store.pending.unstart(pendingId, start, 1000);
        } catch {
          unstarted.set(pendingId, start); // still busy: un-counted on the next pass
        }
        return;
      }
      handlers.fail(where, tip.channelId)(e);
      if (!pendingId) return;
      guarded(tip, "a tip's failed run", () => {
        const wait = t.tipRetryMs[start - 1];
        if (start >= maxStarts || wait === undefined) return void (abandonTip(tip, pendingId, start, { error: errorText(e) }) || lateResult("failed"));
        if (!rt.store.pending.failed(pendingId, start, errorText(e), wait)) return lateResult("failed");
        log.warn("retrying", "a tip's handler failed; it will be run again", {
          channel: tip.channelId,
          event_id: pendingId,
          runs: start,
          retry_in_s: wait / 1000,
          // The usual cause of this one: the handler wrote through a second connection while this one held the database.
          ...(/database is locked|SQLITE_BUSY/i.test(errorText(e)) ? { hint: "onTip runs inside the bot's database transaction: write through bot.db, not another connection" } : {}),
        });
      });
    };
    const forHandler: Tip = { ...tip, attempt: start, ...(receivedAt === undefined ? {} : { receivedAt }) };
    try {
      const r = withSpan("bot.handler", { "bot.handler": where, "joystick.channel.id": tip.channelId, ...(start > 1 ? { "bot.handler.run": start } : {}) }, () => {
        let out: unknown;
        atomic(() => {
          entered = true;
          if (pendingId) warned.delete(`not-started:${pendingId}`);
          out = onTip(rt.channel(tip.channelId), forHandler);
          if (isThenable(out) || !pendingId) return;
          // Removed in the same transaction as the handler's own writes: counted and cleared together, or neither.
          // The row must still be this run's: if it isn't, something else finished or took the tip, and what the
          // handler just wrote must not stand.
          if (!rt.store.pending.done(pendingId, start)) throw new Error("the tip was already finished or taken elsewhere; this run is undone");
        });
        // Anything with a `then` is waited for, not only a native Promise.
        return isThenable(out) ? Promise.resolve(out).then(() => undefined) : undefined;
      });
      if (!(r instanceof Promise)) return void (timed(), handled());
      if (pendingId) {
        // Keep hold of the tip while the handler runs, but not for ever: a handler that never settles stops being
        // protected, and its tip is started again by whoever finds it.
        const id = pendingId;
        const since = rt.clock.now();
        timer = setInterval(() => {
          if (rt.clock.now() - since > t.tipHandlerTimeoutMs) return release(); // the retry pass says so when it takes it
          try {
            if (!rt.store.pending.renew(id, start, t.tipLeaseMs)) release(); // another run took it, or it was given up on
          } catch {
            // The database was busy: the next renewal, or the hold running out, settles it.
          }
        }, t.tipLeaseMs / 3);
        runningTips.set(id, { run: start, since, timer });
      }
      // The tracked promise never rejects: both outcomes are handled here, and neither may throw out.
      handlers.track(r.then(succeeded, failed).catch((e) => log.error("record_failed", "couldn't record a tip's outcome", { channel: tip.channelId, ...(pendingId ? { event_id: pendingId } : {}) }, e)));
    } catch (e) {
      failed(e);
    }
  }

  /**
   * Takes a tip the bot will handle into the database and runs its handler. "duplicate" if its id was seen before;
   * "waiting" if the database can't take it right now (locked for longer than its timeout): the tip is then held in
   * memory and tried again every second.
   */
  function takeInTip(tip: Tip, alreadyParked = false): "taken" | "duplicate" | "waiting" | "failing" {
    const id = tip.eventId!;
    let fresh: boolean;
    try {
      fresh = rt.store.pending.accept(id, "tipped", tip.channelId, tip as unknown as Record<string, unknown>, t.tipLeaseMs);
    } catch (e) {
      // Said once, when it was first held. "failing": it can't be stored for a reason other than a busy database.
      if (alreadyParked) return isBusy(e) ? "waiting" : "failing";
      if (parked.some((t) => t.eventId === id)) return "waiting";
      parked.push(tip);
      if (parked.length > t.tipsParkedMax) {
        const lost = parked.shift()!;
        log.error("lost", "too many tips are waiting for the database: the oldest was dropped and NOT counted", { channel: lost.channelId, event_id: lost.eventId, amount: lost.amount });
        onError(new Error("a tip was dropped because the database stayed unavailable"), { where: "tip", channelId: lost.channelId });
      }
      log.error("store_retrying", "a tip couldn't be stored: it is held in memory and tried again every second, and is lost if the bot stops first", { channel: tip.channelId, event_id: id, amount: tip.amount }, e);
      onError(e, { where: "tip", channelId: tip.channelId });
      return "waiting";
    }
    if (!fresh) return "duplicate";
    metrics.event("tipped");
    stats.add("tips");
    deliverTip(tip, id, 1);
    return "taken";
  }

  // ---------- typed tips (`typedTipMessages`) ----------
  // Joystick's tipped event doesn't carry what the viewer typed after `!tip <amount>`: that is only in their own chat
  // line, sent as an ordinary message around the same time. So a tip without a message is stored held (no run started)
  // until that line arrives (same channel, viewer and amount) or `typedTipWaitMs` passes, and a line that came first
  // waits as long for its tip. One line labels one tip, oldest first. The held tip is in the database, so a restart
  // during the wait doesn't lose it: the retry pass then runs it without the message. The lines are in memory only.
  /** Joystick's own tip command as typed in chat, with a message after the amount. */
  const TIP_LINE = /^!tip\s+(\d{1,9})\s+(\S.*)$/i;
  const heldTips = new Map<string, { tip: Tip; at: number }[]>();
  const tipLines = new Map<string, { message: string; at: number }[]>();
  const tipKey = (channelId: string, username: string, amount: number) => `${channelId}\n${username.toLowerCase()}\n${amount}`;
  const inWait = (at: number) => rt.clock.now() - at <= t.typedTipWaitMs;
  /** Takes the oldest entry still inside the wait, dropping the key once it's empty. */
  function takeWaiting<T extends { at: number }>(map: Map<string, T[]>, key: string): T | undefined {
    const list = map.get(key);
    if (!list) return undefined;
    const i = list.findIndex((x) => inWait(x.at));
    const [found] = i < 0 ? [] : list.splice(i, 1);
    if (list.length === 0) map.delete(key);
    return found;
  }
  const pushTo = <T,>(map: Map<string, T[]>, key: string, v: T) => void (map.get(key)?.push(v) ?? map.set(key, [v]));
  // No names or text in the log: the order and gap show how Joystick really sends the pair, to tune the wait.
  const paired = (tip: Tip, order: "tip_first" | "chat_first", gapMs: number) =>
    log.debug("message_received", "typed tip paired with its chat line", { channel: tip.channelId, amount: tip.amount, order, gap_ms: gapMs });

  /** Stores a tip that came without a message, held for its chat line. Outcomes as `takeInTip`. */
  function holdTip(tip: Tip): "taken" | "duplicate" | "waiting" | "failing" {
    let fresh: boolean;
    try {
      fresh = rt.store.pending.accept(tip.eventId!, "tipped", tip.channelId, tip as unknown as Record<string, unknown>, t.typedTipWaitMs, true);
    } catch {
      // The database can't take it right now: the usual intake holds it in memory, says so, and tries again.
      return takeInTip(tip);
    }
    if (!fresh) return "duplicate";
    metrics.event("tipped");
    stats.add("tips");
    pushTo(heldTips, tipKey(tip.channelId, tip.username, tip.amount), { tip, at: rt.clock.now() });
    return "taken";
  }

  /** A viewer's chat line: if it's `!tip <amount> <message>`, it gives its message to their held tip, or waits for it. */
  function noteTipLine(chat: Chat) {
    const m = chat.text.trim().match(TIP_LINE);
    if (!m) return;
    const key = tipKey(chat.channelId, chat.username, Number(m[1]));
    const message = m[2]!.trim();
    const held = takeWaiting(heldTips, key);
    if (!held) return pushTo(tipLines, key, { message, at: rt.clock.now() });
    const tip: Tip = { ...held.tip, message };
    let mine: boolean;
    try {
      mine = rt.store.pending.release(tip.eventId!, tip as unknown as Record<string, unknown>, t.tipLeaseMs);
    } catch (e) {
      // The tip stays stored as it is: the retry pass runs it once its wait is over, without the message.
      return log.warn("message_lost", "a typed tip's chat line couldn't be attached (the database was busy): the tip is handled without its message", { channel: tip.channelId, event_id: tip.eventId }, e);
    }
    if (!mine) return; // the retry pass started it a moment ago, as it was stored
    paired(tip, "tip_first", rt.clock.now() - held.at);
    deliverTip(tip, tip.eventId, 1);
  }

  /** Forgets held tips whose wait is over (the retry pass runs them from the database) and lines that had no tip. */
  function pruneTyped() {
    for (const [key, list] of heldTips) {
      const kept = list.filter((x) => inWait(x.at));
      if (kept.length) heldTips.set(key, kept);
      else heldTips.delete(key);
    }
    for (const [key, list] of tipLines) {
      const kept = list.filter((x) => inWait(x.at));
      if (kept.length < list.length) log.info("line_dropped", "a typed !tip line had no tip", { channel: key.split("\n")[0], lines: list.length - kept.length });
      if (kept.length) tipLines.set(key, kept);
      else tipLines.delete(key);
    }
  }

  /** A readable tip: counted once, stored and handled, or shown (a test tip). */
  function acceptTip(tip: Tip) {
    // A blocked viewer's tip is dropped like their chat, so the bot never counts or names them on stream.
    // Bots that must still count the purchase (e.g. stock of a limited item) opt in and get `blocked: true`.
    const blocked = !tip.test && rt.store.blocks.has(tip.channelId, tip.username);
    const forBot: Tip = blocked ? { ...tip, blocked } : tip;
    const deliver = !tip.test && !!def.onTip && (!blocked || !!def.receiveBlockedTips);
    // A tip the bot will handle is stored as pending in the same step that records its id, so from then on it is
    // either handled or still waiting: never lost between the two.
    // A bot that reads typed tip messages: a tip without one takes its chat line's, or waits for it (see above).
    const typed = deliver && !!def.typedTipMessages && !forBot.message;
    const line = typed ? takeWaiting(tipLines, tipKey(tip.channelId, tip.username, tip.amount)) : undefined;
    const withLine: Tip = line ? { ...forBot, message: line.message } : forBot;
    if (line) paired(tip, "chat_first", rt.clock.now() - line.at);
    if (deliver && tip.eventId) {
      const outcome = typed && !line ? holdTip(forBot) : takeInTip(withLine);
      if (outcome === "duplicate") (stats.add("tips_dup"), metrics.duplicate("tipped"));
      return;
    }
    if (!rt.store.seen(tip.eventId)) return void (stats.add("tips_dup"), metrics.duplicate("tipped"));
    metrics.event("tipped");
    // A test tip moved no tokens: it never counts, it only reaches bots that show it (onTestTip).
    if (tip.test) {
      stats.add("tips_test");
      const onTestTip = def.onTestTip;
      if (onTestTip) handlers.run("onTestTip", tip.channelId, () => onTestTip(rt.channel(tip.channelId), tip));
      return;
    }
    stats.add("tips");
    // No event id: it can't be tracked, so it gets one try.
    if (deliver) deliverTip(withLine, undefined, 1);
  }

  /** The rows of tips that are waiting for their handler, removed with the channel: they name viewers. */
  function removeStored(channelId: string) {
    const dropped = rt.store.pending.removeChannel(channelId);
    if (dropped) log.warn("removed", "unhandled tips were removed with the channel", { channel: channelId, count: dropped });
  }

  return {
    /** A tip event (readable or not): true if it was one, and it has been dealt with. */
    receive(ev: any): boolean {
      const tip = parseTip(ev);
      if (!tip && isTipEvent(ev)) {
        // A tip is money: one that can't be read must be loud, not one more "unknown event".
        stats.add("tips_unreadable");
        metrics.unreadable("tipped");
        const channelId = ev.channel_id ?? ev.channelId;
        log.error("read_failed", "a tip event couldn't be read: the tip was NOT counted", {
          ...(channelId != null ? { channel: String(channelId) } : {}),
          ...(typeof ev.id === "string" ? { event_id: ev.id } : {}),
          shape: eventShape(ev),
        });
        onError(new Error("a tip event couldn't be read"), { where: "tip", ...(channelId != null ? { channelId: String(channelId) } : {}) });
        return true;
      }
      if (!tip) return false;
      acceptTip(tip);
      return true;
    },
    /** A viewer's chat line: with `typedTipMessages`, a `!tip <amount> <message>` line labels their tip. */
    noteLine(chat: Chat) {
      if (def.typedTipMessages && def.onTip && !chat.roles.bot) noteTipLine(chat);
    },
    /**
     * Stores the tips that were waiting for the database, and runs again the tips whose handler failed earlier (or
     * never finished, because the process handling them died) and whose wait is over. A running bot calls this every
     * second. Safe to run in several processes on one database: each tip is taken by one of them.
     */
    retryPending() {
      pruneTyped();
      // While the database is locked by something else, every statement waits out its whole timeout with the event
      // loop stopped (nothing else runs: no renewals, no chat). So the pass ends at the first sign of it, and the next
      // one, a second later, starts over.
      const sayBusy = (e?: unknown) => {
        if (!busySaid) log.warn("db_busy_retrying", "the database is busy: waiting tips are looked at again shortly", { held: parked.length || undefined }, e);
        busySaid = true;
      };
      const busy = (e: unknown) => isBusy(e) && (sayBusy(e), true);
      // Tips already handled whose row couldn't be removed: remove it now.
      for (const [id, run] of unfinished) {
        try {
          rt.store.pending.done(id, run);
          unfinished.delete(id);
        } catch (e) {
          if (busy(e)) return;
        }
      }
      // Runs that never started and are still counted: un-count them, so they can be started.
      for (const [id, run] of unstarted) {
        try {
          rt.store.pending.unstart(id, run, 0);
          unstarted.delete(id);
        } catch (e) {
          if (busy(e)) return;
        }
      }
      // Tips held in memory, oldest first, one at a time: a tip leaves the list only once it is stored (or turns out
      // to be a duplicate). If the database is busy, the rest wait for the next pass. One that can't be stored for
      // another reason goes to the back, so it doesn't hold up the ones behind it.
      for (let left = parked.length; left > 0 && parked.length; left--) {
        const head = parked[0]!;
        const outcome = takeInTip(head, true);
        if (outcome === "waiting") return sayBusy();
        parked.shift();
        if (outcome !== "failing") {
          log.info("store_recovered", "a tip held in memory was stored", { channel: head.channelId, event_id: head.eventId, held: parked.length });
          continue;
        }
        parked.push(head);
        // Still said now and then: it is lost if the bot stops, and somebody has to look at why.
        if (rt.clock.now() - failingSaidAt >= t.failingTipNoticeMs) {
          failingSaidAt = rt.clock.now();
          log.error("store_failed", "a tip held in memory still can't be stored, and not because the database is busy: it is lost if the bot stops", { channel: head.channelId, event_id: head.eventId, held: parked.length });
        }
      }
      let due: ReturnType<typeof rt.store.pending.due>;
      try {
        due = rt.store.pending.due();
      } catch (e) {
        if (busy(e)) return;
        throw e;
      }
      for (const row of due) {
        if (unfinished.has(row.id) || unstarted.has(row.id)) continue; // settled above when the database allows
        const mine = runningTips.get(row.id);
        if (mine) {
          // This process is running it. Its hold lapsed anyway (the database or the event loop was busy), which is no
          // reason to start it a second time here, unless it has run past the time limit.
          if (rt.clock.now() - mine.since <= t.tipHandlerTimeoutMs) continue;
          clearInterval(mine.timer);
          runningTips.delete(row.id);
          log.warn("handler_timed_out", "a tip's handler is still running after the time limit: the tip is started again", { channel: row.channelId, event_id: row.id, run: mine.run });
        }
        const tip = row.payload as unknown as Tip;
        try {
          if (row.type !== "tipped" || !def.onTip) {
            // Not this bot's to handle as it is built now. Kept, looked at again in an hour, and said once.
            rt.store.pending.postpone(row.id, NO_HANDLER, t.tipNoHandlerRetryMs);
            if (!warned.has(row.type)) (warned.add(row.type), log.warn("handler_misconfigured", "stored events have no handler in this bot; they are kept for 30 days", { type: row.type.slice(0, 40) }));
            continue;
          }
          if (row.attempts >= maxStarts) {
            // Its last allowed run started and never reported back (the process died, or the handler never settled).
            abandonTip(tip, row.id, row.attempts, { error: row.lastError ?? "its last run never finished", nextAttemptAt: row.nextAttemptAt }, true);
            continue;
          }
          // The streamer may have blocked the viewer since the tip arrived: the same rule as for a new tip.
          if (!tip.blocked && !def.receiveBlockedTips && rt.store.blocks.has(tip.channelId, tip.username)) {
            rt.store.pending.done(row.id);
            log.info("dropped", "a waiting tip was dropped: its viewer has been blocked since", { channel: tip.channelId, event_id: row.id });
            continue;
          }
          if (!rt.store.pending.claim(row, t.tipLeaseMs)) continue; // another process, or another pass, took it
          // A held tip (no run started yet) gets its first run here: that isn't a retry.
          if (row.attempts > 0) (stats.add("tips_retried"), metrics.retried("tipped"));
          deliverTip(tip, row.id, row.attempts + 1, row.attempts > 0 ? row.receivedAt : undefined);
        } catch (e) {
          if (busy(e)) return;
          // One row that can't be dealt with must not stop the others being looked at.
          log.error("retry_failed", "a waiting tip couldn't be looked at; it stays where it is", { channel: row.channelId, event_id: row.id }, e);
        }
      }
      if (busySaid) log.info("db_busy_recovered", "the database is answering again: waiting tips are being looked at");
      busySaid = false;
    },
    /** One retry pass, as the bot's timer runs it: a pass that fails is logged and the next one tries again. */
    retryPass() {
      try {
        this.retryPending();
      } catch (e) {
        log.error("retry_scan_failed", "couldn't look for tips to retry", {}, e);
        onError(e, { where: "retryPending" });
      }
    },
    /** Tips held in memory because the database couldn't store them yet. */
    /** Tips taken in for the channel whose handler hasn't finished yet (see `rt.tipsWaiting`), oldest first. */
    waiting(channelId: string): WaitingTip[] {
      return rt.store.pending
        .all()
        .filter((p) => p.type === "tipped" && p.channelId === channelId && p.nextAttemptAt !== NEVER)
        .map((p) => {
          const tip = p.payload as unknown as Tip;
          return { username: tip.username, amount: tip.amount, receivedAt: p.receivedAt, ...(tip.test ? { test: true as const } : {}) };
        })
        .sort((a, b) => a.receivedAt - b.receivedAt);
    },
    get parked() {
      return parked.length;
    },
    /** The bot was removed from the channel: tips still held in memory for it go. Touches no database, so it can't fail. */
    forgetHeld(channelId: string) {
      const before = parked.length;
      parked = parked.filter((t) => t.channelId !== channelId);
      // Tips held for a chat line (their rows go with the channel's other pending events) and lines waiting for a tip.
      for (const map of [heldTips, tipLines]) for (const key of map.keys()) if (key.startsWith(`${channelId}\n`)) map.delete(key);
      const held = before - parked.length;
      if (held) log.warn("removed", "tips still waiting to be stored were dropped with the channel", { channel: channelId, count: held });
    },
    removeStored,
    /** The note on rows this bot has no handler for (so housekeeping can find them). */
    unhandledNote: NO_HANDLER,
    /** Stops keeping tips' holds alive (the bot is stopping; what is unfinished is picked up at the next start). */
    close() {
      for (const r of runningTips.values()) clearInterval(r.timer);
      runningTips.clear();
    },
  };
}
