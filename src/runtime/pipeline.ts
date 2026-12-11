import type { StreamSession } from "./streams";
import { overlaySizeText } from "./types";
import { isTipEvent, parseChat, parseChatEdit, parsePresence, parseStreamEvent, parseTip, type Chat, type Roles, type Tip } from "../joystick/events";
import { Cooldowns, WindowLimiter } from "./safety/limits";
import { usernameShaped, ViewerInput } from "./safety/safe-text";
import { matchCommand, parseArgs, startsWithCommandWord, usage, type CommandDef, type CommandSpec, type Who } from "./commands";
import type { ControlCore } from "./control";
import type { Messages } from "./messages";
import type { Tuning } from "./tuning";
import { safeErrorHook, type ErrorHook } from "../telemetry/errors";
import { createLogger, sdkLogs, type Logger } from "../telemetry/log";
import { createMetrics, type CommandOutcome, type Metrics } from "../telemetry/metrics";
import { withSpan } from "../telemetry/tracing";
import type { SettingsSchema } from "./settings";
import type { BotDefinition, Runtime } from "./types";

/** Joystick's scope for whispers: without it, a whispered reply goes to chat instead. */
export const WHISPER_SCOPE = "chat:whisper:write";

const hasRole = (roles: Roles, who: Who) =>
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
  /**
   * Runs `fn` so that everything it writes to the database, and every chat message it queues, happens together or not
   * at all (`createBot` supplies it). The default runs it plainly.
   */
  atomic: (fn: () => void) => void = (fn) => fn(),
  o: {
    tuning: Tuning;
    messages: Messages;
    /** Control, when the bot offers it: the core, its chat options, and the channel's web link (null when web is off). */
    control?: { core: ControlCore; chat?: { trigger: string; actions?: string[]; names?: Partial<Record<string, string>> }; link(channelId: string): string | null };
  },
) {
  const logs = sdkLogs(log);
  const t = o.tuning;
  const m = o.messages;
  const cooldowns = new Cooldowns(rt.clock);
  // The command limits are per minute, as their settings say.
  const MINUTE = 60_000;
  const channelLimit = new WindowLimiter(MINUTE, rt.clock, t.limiterMaxKeys);
  const modLimit = new WindowLimiter(MINUTE, rt.clock, t.limiterMaxKeys);
  const handlers = def.handlers as Record<string, (ctx: any, args: any) => void | Promise<void>>;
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

  // Counts since the last heartbeat (see `takeStats`): numbers only.
  const blank = () => ({ gateway_errors: 0, tips: 0, tips_dup: 0, tips_test: 0, tips_unreadable: 0, tips_retried: 0, tips_abandoned: 0, chats: 0, chats_dup: 0, chats_not_public: 0, chat_edits: 0, commands: 0, presence: 0, stream_events: 0, unknown_events: 0, handler_errors: 0 });
  let stats = blank();

  // `where` is a handler name (onTip, onChat…) or a command the bot defines (never free chat text).
  const fail = (where: string, channelId: string) => (e: unknown) => {
    stats.handler_errors++;
    metrics.handlerError(where);
    logs.handler.error("failed", `${where} failed`, { channel: channelId, where }, e);
    onError(e, { where, channelId });
  };

  /** Handlers that returned a promise and haven't settled yet, so a shutdown can wait for them. */
  const running = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    running.add(p);
    void p.finally(() => running.delete(p));
  };

  /** Runs a bot's handler in its own span, timed. A handler that throws (now or later, if it's async) is caught here. */
  function run(where: string, channelId: string, fn: () => void | Promise<void>) {
    const started = performance.now();
    const timed = () => metrics.handler(where, (performance.now() - started) / 1000);
    const done = () => (timed(), logs.handler.debug("handled", `${where} finished`, { channel: channelId, where, ms: Math.round(performance.now() - started) }));
    try {
      const r = withSpan("bot.handler", { "bot.handler": where, "joystick.channel.id": channelId }, () => fn());
      if (r instanceof Promise) track(r.then(done, (e) => (timed(), fail(where, channelId)(e))));
      else done();
    } catch (e) {
      timed();
      fail(where, channelId)(e);
    }
  }

  // ---------- tips: taken in before they're handled, and tried again if handling fails ----------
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
      logs.tip.error("record_failed", `couldn't record ${what}`, { channel: tip.channelId, ...(tip.eventId ? { event_id: tip.eventId } : {}) }, e);
      onError(e, { where: "onTip", channelId: tip.channelId });
    }
  };

  /**
   * The tip's handler failed for good, or its last allowed run never reported back: say so loudly and keep the row.
   * False, and nothing said, if the tip was no longer run `run`'s to give up on (another process settled it).
   */
  function abandonTip(tip: Tip, id: string, run: number, o: { error?: string; nextAttemptAt?: number }, silent = false): boolean {
    if (!rt.store.pending.abandon(id, run, o)) return false;
    stats.tips_abandoned++;
    metrics.abandoned("tipped");
    logs.tip.error(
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
      logs.tip.warn("result_timed_out", `a tip's handler ${what} after its hold on the tip had ended (another run took it, or it was given up on): the tip may have been handled twice`, {
        channel: tip.channelId,
        event_id: pendingId,
        run: start,
      });
    const handled = () => logs.tip.debug("handled", "tip handled", { channel: tip.channelId, ...(tip.eventId ? { event_id: tip.eventId } : {}), amount: tip.amount, run: start });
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
        logs.tip.error("record_failed", "a tip was handled but couldn't be marked done: it is held and marked on the next pass", { channel: tip.channelId, event_id: pendingId }, e);
      }
    };
    const failed = (e: unknown) => {
      timed();
      release();
      if (pendingId && !entered) {
        // The handler never ran: the database couldn't be locked for it. That isn't one of the tip's runs.
        if (!warned.has(`not-started:${pendingId}`)) {
          warned.add(`not-started:${pendingId}`);
          logs.tip.warn("start_retrying", "a tip's handler couldn't be started (the database was busy); it will be started shortly", { channel: tip.channelId, event_id: pendingId }, e);
        }
        try {
          rt.store.pending.unstart(pendingId, start, 1000);
        } catch {
          unstarted.set(pendingId, start); // still busy: un-counted on the next pass
        }
        return;
      }
      fail(where, tip.channelId)(e);
      if (!pendingId) return;
      guarded(tip, "a tip's failed run", () => {
        const wait = t.tipRetryMs[start - 1];
        if (start >= maxStarts || wait === undefined) return void (abandonTip(tip, pendingId, start, { error: errorText(e) }) || lateResult("failed"));
        if (!rt.store.pending.failed(pendingId, start, errorText(e), wait)) return lateResult("failed");
        logs.tip.warn("retrying", "a tip's handler failed; it will be run again", {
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
      track(r.then(succeeded, failed).catch((e) => logs.tip.error("record_failed", "couldn't record a tip's outcome", { channel: tip.channelId, ...(pendingId ? { event_id: pendingId } : {}) }, e)));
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
        logs.tip.error("lost", "too many tips are waiting for the database: the oldest was dropped and NOT counted", { channel: lost.channelId, event_id: lost.eventId, amount: lost.amount });
        onError(new Error("a tip was dropped because the database stayed unavailable"), { where: "tip", channelId: lost.channelId });
      }
      logs.tip.error("store_retrying", "a tip couldn't be stored: it is held in memory and tried again every second, and is lost if the bot stops first", { channel: tip.channelId, event_id: id, amount: tip.amount }, e);
      onError(e, { where: "tip", channelId: tip.channelId });
      return "waiting";
    }
    if (!fresh) return "duplicate";
    metrics.event("tipped");
    stats.tips++;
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
    logs.tip.debug("message_received", "typed tip paired with its chat line", { channel: tip.channelId, amount: tip.amount, order, gap_ms: gapMs });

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
    stats.tips++;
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
      return logs.tip.warn("message_lost", "a typed tip's chat line couldn't be attached (the database was busy): the tip is handled without its message", { channel: tip.channelId, event_id: tip.eventId }, e);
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
      if (kept.length < list.length) logs.tip.info("line_dropped", "a typed !tip line had no tip", { channel: key.split("\n")[0], lines: list.length - kept.length });
      if (kept.length) tipLines.set(key, kept);
      else tipLines.delete(key);
    }
  }

  const hasWhisper = (channelId: string) => !!rt.store.channels.find(channelId)?.scope?.split(/\s+/).includes(WHISPER_SCOPE);

  /**
   * Whispers each text to whoever asked, one after another so they arrive in order; any Joystick refuses goes to chat
   * instead. Without the whisper permission everything goes to chat right away, so it keeps its place in order.
   * With `allowChat` false (the message asked wasn't public) nothing ever falls back to chat: it's dropped instead.
   */
  function whisperOrChat(channelId: string, username: string, allowChat: boolean, texts: string[], evenIfPaused = false) {
    const toChat = (text: string) => void (allowChat && rt.say(channelId, text, "command", undefined, { evenIfPaused }));
    if (!hasWhisper(channelId)) return texts.forEach(toChat);
    void (async () => {
      for (const text of texts) if (!(await rt.whisper(channelId, username, text))) toChat(text);
    })().catch(fail("reply", channelId)); // queueing chat can fail (a busy database): never an unhandled rejection
  }

  /**
   * Sends a link only by whisper (Joystick drops public bot messages that link to a domain it hasn't allowed). Without
   * the whisper permission, or if the whisper fails, `elsewhere` (where to find it, never the link) goes to chat instead.
   */
  function whisperLink(chat: Chat, what: string, text: string, elsewhere: string) {
    const ch = chat.channelId;
    const fields = { channel: ch, link: what };
    const hint = () => isPublic(chat) && rt.say(ch, elsewhere, "command", undefined, { evenIfPaused: true });
    if (!hasWhisper(ch)) return logs.control.warn("link_refused", "no whisper permission: said where to find the link instead", fields), void hint();
    rt.whisper(ch, chat.username, text).then(
      (ok) =>
        void (ok
          ? logs.control.info("link_sent", "link whispered", fields)
          : (logs.control.warn("link_refused", "Joystick refused the whisper: said where to find the link instead", fields), hint())),
      // Never logged: the text can hold a secret.
      () => void (logs.control.warn("link_failed", "whisper failed: said where to find the link instead", fields), hint()),
    );
  }

  function sendControlLink(chat: Chat) {
    const ch = chat.channelId;
    const link = o.control?.link(ch) ?? null;
    if (!link) return logs.control.info("link_refused", "control link asked for, but web control is off", { channel: ch });
    // The link gives everything the streamer can do, so mods only get it if the streamer allows it.
    const allowed =
      chat.roles.streamer ||
      (chat.roles.mod && !rt.store.blocks.has(ch, chat.username) && (rt.settingsFor(ch) as Record<string, unknown>).modsGetControlLink === true);
    if (!allowed) return logs.control.info("link_refused", "control link refused", { channel: ch });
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
    const size = def.overlaySize ? overlaySizeText(def.overlaySize) : "";
    whisperLink(chat, "overlay", m.overlayLink({ name, url, size }), m.overlayLinkElsewhere({ name, asker: chat.roles.streamer ? "streamer" : "mod" }));
    const extra = def.overlayNote?.(ch);
    if (extra && hasWhisper(ch)) void rt.whisper(ch, chat.username, extra);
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
        logs.chat.debug("private_received", "chat message that isn't public", { channel: chat.channelId, visibility: chat.visibility.slice(0, 40) });
      }
    }
    // Whose channel this is. Joystick names the streamer on chat messages.
    const owner = chat.streamer ? usernameShaped(chat.streamer) : null;
    if (owner) {
      try {
        rt.store.channels.noteStreamer(chat.channelId, owner);
      } catch (e) {
        logs.chat.warn("streamer_save_failed", "couldn't save the streamer name", { channel: chat.channelId }, e);
      }
    }
    if (chat.roles.bot) {
      const onBotChat = def.onBotChat;
      if (onBotChat) run("onBotChat", chat.channelId, () => onBotChat(rt.channel(chat.channelId), chat));
      return;
    }
    const onChat = def.onChat;
    if (onChat && !rt.store.blocks.has(chat.channelId, chat.username)) run("onChat", chat.channelId, () => onChat(rt.channel(chat.channelId), chat));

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

    stats.commands++;
    // A command sent in a message that isn't public is never answered in public chat.
    const publicOk = isPublic(chat);
    const whisper = (text: string) => whisperOrChat(ch, chat.username, publicOk, [text], !!cmd.whilePaused || isControl);
    const parsed = parseArgs(cmd, tokens);
    if (!parsed) return outcome("bad_arguments"), whisper(m.usage({ emoji: def.info.emoji, line: usage(cmd, "chat") }));
    outcome("ran");
    logs.chat.debug("command_handled", "command run", { channel: ch, command: id });

    const base = rt.channel(ch);
    const reply = (text: string) =>
      cmd.reply === "chat" && publicOk ? void rt.say(ch, text, "command", undefined, { evenIfPaused: !!cmd.whilePaused }) : whisper(text);

    if (isControl) {
      const action = id.slice(CONTROL.length);
      const args = action === "settings.set" ? { values: { [String((parsed.setting as { raw: string }).raw)]: (parsed.value as { raw: string }).raw } } : parsed;
      const actor = { role: chat.roles.streamer ? "streamer" : "mod", name: chat.username, via: "chat" } as const;
      void o.control!.core.run(ch, actor, action, args, fail(`control ${action}`, ch)).then((r) => {
        const text = `${def.info.emoji} ${r.ok ? (r.message ?? m.control.done) : r.message}`;
        // Answered even while paused: pausing and resuming are control actions too.
        if (r.ok && cmd.reply === "chat" && publicOk) rt.say(ch, text, "command", undefined, { evenIfPaused: true });
        else whisper(text);
      }).catch(fail(`control ${action}`, ch));
      return;
    }

    const handler = handlers[id]!;
    run(`command:${id}`, ch, () =>
      handler(
        {
          ...base,
          user: { username: chat.username, roles: chat.roles },
          args: tokens.map((a) => new ViewerInput(a)),
          reply,
          fail: whisper,
          help: () => whisperOrChat(ch, chat.username, publicOk, helpText(chat), !!cmd.whilePaused),
          sendOverlayLink: () => sendOverlayLink(chat),
          sendControlLink: () => sendControlLink(chat),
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

  return {
    /** A stream ended and/or started (see rt.streams): the bot's hooks, ended first. */
    streamChange(channelId: string, change: { started?: StreamSession; ended?: StreamSession }) {
      const { onStreamStart, onStreamEnd } = def;
      const { started, ended } = change;
      if (ended && onStreamEnd) run("onStreamEnd", channelId, () => onStreamEnd(rt.channel(channelId), ended));
      if (started && onStreamStart) run("onStreamStart", channelId, () => onStreamStart(rt.channel(channelId), started));
    },
    /** Joystick's stream status changed without a start or end event the bot heard (see onLiveStatus). */
    liveStatus(channelId: string, live: boolean) {
      const onLiveStatus = def.onLiveStatus;
      if (onLiveStatus) run("onLiveStatus", channelId, () => onLiveStatus(rt.channel(channelId), live));
    },
    handleEvent(ev: any) {
      // Every event, with its fields' names and types (never their values): what Joystick sends, as it arrives.
      const type = String(ev?.type ?? ev?.event ?? "unknown").slice(0, 40);
      logs.event.debug("received", `received ${type}`, { type, ...(ev?.channel_id != null ? { channel: String(ev.channel_id) } : {}), shape: describe(ev) });
      const tip = parseTip(ev);
      if (!tip && isTipEvent(ev)) {
        // A tip is money: one that can't be read must be loud, not one more "unknown event".
        stats.tips_unreadable++;
        metrics.unreadable("tipped");
        const channelId = ev.channel_id ?? ev.channelId;
        logs.tip.error("read_failed", "a tip event couldn't be read: the tip was NOT counted", {
          ...(channelId != null ? { channel: String(channelId) } : {}),
          ...(typeof ev.id === "string" ? { event_id: ev.id } : {}),
          shape: describe(ev),
        });
        onError(new Error("a tip event couldn't be read"), { where: "tip", ...(channelId != null ? { channelId: String(channelId) } : {}) });
        return;
      }
      if (tip) {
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
          if (outcome === "duplicate") (stats.tips_dup++, metrics.duplicate("tipped"));
          return;
        }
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
        // No event id: it can't be tracked, so it gets one try.
        if (deliver) deliverTip(withLine, undefined, 1);
        return;
      }
      const chat = parseChat(ev);
      if (chat) {
        // A message delivered twice (two connections, or a replay after a reconnect) must not run a command twice.
        if (!rt.store.seen(chat.eventId)) return void (stats.chats_dup++, metrics.duplicate("new_message"));
        stats.chats++;
        metrics.event("new_message");
        if (def.typedTipMessages && def.onTip && !chat.roles.bot) noteTipLine(chat);
        return handleChat(chat);
      }

      const edit = parseChatEdit(ev);
      if (edit) {
        stats.chat_edits++;
        metrics.event("edit_message");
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
        const onPresence = def.onPresence;
        if (onPresence) run("onPresence", presence.channelId, () => onPresence(rt.channel(presence.channelId), presence));
        return;
      }

      const other = parseStreamEvent(ev);
      if (other) {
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
        if (!busySaid) logs.tip.warn("db_busy_retrying", "the database is busy: waiting tips are looked at again shortly", { held: parked.length || undefined }, e);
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
          logs.tip.info("store_recovered", "a tip held in memory was stored", { channel: head.channelId, event_id: head.eventId, held: parked.length });
          continue;
        }
        parked.push(head);
        // Still said now and then: it is lost if the bot stops, and somebody has to look at why.
        if (rt.clock.now() - failingSaidAt >= t.failingTipNoticeMs) {
          failingSaidAt = rt.clock.now();
          logs.tip.error("store_failed", "a tip held in memory still can't be stored, and not because the database is busy: it is lost if the bot stops", { channel: head.channelId, event_id: head.eventId, held: parked.length });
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
          logs.tip.warn("handler_timed_out", "a tip's handler is still running after the time limit: the tip is started again", { channel: row.channelId, event_id: row.id, run: mine.run });
        }
        const tip = row.payload as unknown as Tip;
        try {
          if (row.type !== "tipped" || !def.onTip) {
            // Not this bot's to handle as it is built now. Kept, looked at again in an hour, and said once.
            rt.store.pending.postpone(row.id, NO_HANDLER, t.tipNoHandlerRetryMs);
            if (!warned.has(row.type)) (warned.add(row.type), logs.event.warn("handler_misconfigured", "stored events have no handler in this bot; they are kept for 30 days", { type: row.type.slice(0, 40) }));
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
            logs.tip.info("dropped", "a waiting tip was dropped: its viewer has been blocked since", { channel: tip.channelId, event_id: row.id });
            continue;
          }
          if (!rt.store.pending.claim(row, t.tipLeaseMs)) continue; // another process, or another pass, took it
          // A held tip (no run started yet) gets its first run here: that isn't a retry.
          if (row.attempts > 0) (stats.tips_retried++, metrics.retried("tipped"));
          deliverTip(tip, row.id, row.attempts + 1, row.attempts > 0 ? row.receivedAt : undefined);
        } catch (e) {
          if (busy(e)) return;
          // One row that can't be dealt with must not stop the others being looked at.
          logs.tip.error("retry_failed", "a waiting tip couldn't be looked at; it stays where it is", { channel: row.channelId, event_id: row.id }, e);
        }
      }
      if (busySaid) logs.tip.info("db_busy_recovered", "the database is answering again: waiting tips are being looked at");
      busySaid = false;
    },
    /** Tips held in memory because the database couldn't store them yet. */
    get parked() {
      return parked.length;
    },
    /** The bot was removed from the channel: tips still held in memory for it go too. */
    forgetChannel(channelId: string): number {
      const before = parked.length;
      parked = parked.filter((t) => t.channelId !== channelId);
      // Tips held for a chat line (their rows go with the channel's other pending events) and lines waiting for a tip.
      for (const map of [heldTips, tipLines]) for (const key of map.keys()) if (key.startsWith(`${channelId}\n`)) map.delete(key);
      return before - parked.length;
    },
    /** The note on rows this bot has no handler for (so housekeeping can find them). */
    unhandledNote: NO_HANDLER,
    /** Stops keeping tips' holds alive (the bot is stopping; what is unfinished is picked up at the next start). */
    close() {
      for (const r of runningTips.values()) clearInterval(r.timer);
      runningTips.clear();
    },
    /** Settles when every handler that is running now has finished (a shutdown waits on this, up to a limit). */
    idle: () => Promise.allSettled([...running]).then(() => undefined),
    /** How many async handlers are still running. */
    get busy() {
      return running.size;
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
