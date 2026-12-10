import type { StreamSession } from "./streams";
import { overlaySizeText } from "./types";
import { isTipEvent, parseChat, parseChatEdit, parsePresence, parseStreamEvent, parseTip, type Chat, type Roles, type Tip } from "../joystick/events";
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
/**
 * How long a run of a tip's handler holds the tip before anyone else may take it. A sync handler finishes at once; an
 * async one renews this while it runs. It is also how long a tip waits after the process handling it died.
 */
export const TIP_LEASE_MS = 30_000;
/** How long to wait before each retry of a tip whose handler failed. After the last one the tip is given up on. */
export const TIP_RETRY_MS = [2_000, 10_000, 60_000, 300_000, 900_000];
/** An async handler still running after this long stops being protected: its tip may be started again. */
export const TIP_HANDLER_TIMEOUT_MS = 120_000;
/** Tips waiting in memory because the database couldn't take them (it was locked). Past this, the oldest is dropped. */
export const TIP_PARKED_MAX = 1000;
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
  /**
   * Runs `fn` so that everything it writes to the database, and every chat message it queues, happens together or not
   * at all (`createBot` supplies it). The default runs it plainly.
   */
  atomic: (fn: () => void) => void = (fn) => fn(),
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
  const blank = () => ({ gateway_errors: 0, tips: 0, tips_dup: 0, tips_test: 0, tips_unreadable: 0, tips_retried: 0, tips_abandoned: 0, chats: 0, chats_dup: 0, chats_not_public: 0, chat_edits: 0, commands: 0, presence: 0, stream_events: 0, unknown_events: 0, handler_errors: 0 });
  let stats = blank();

  // `where` is a handler name (onTip, onChat…) or a command the bot defines (never free chat text).
  const fail = (where: string, channelId: string) => (e: unknown) => {
    stats.handler_errors++;
    metrics.handlerError(where);
    log.error("handler.failed", `${where} failed`, { channel: channelId, where }, e);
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
    try {
      const r = withSpan("bot.handler", { "bot.handler": where, "joystick.channel.id": channelId }, () => fn());
      if (r instanceof Promise) track(r.then(timed, (e) => (timed(), fail(where, channelId)(e))));
      else timed();
    } catch (e) {
      timed();
      fail(where, channelId)(e);
    }
  }

  // ---------- tips: taken in before they're handled, and tried again if handling fails ----------
  /** How many times a tip's handler may be started: once, plus the bot's retries (a whole number from 0 to 5). */
  const retries = Number.isFinite(def.tipRetries) ? Math.floor(def.tipRetries as number) : TIP_RETRY_MS.length;
  const maxStarts = 1 + Math.max(0, Math.min(retries, TIP_RETRY_MS.length));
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
      log.error("tip.bookkeeping_failed", `couldn't record ${what}`, { channel: tip.channelId, ...(tip.eventId ? { event_id: tip.eventId } : {}) }, e);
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
    log.error(
      "tip.abandoned",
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
      log.warn("tip.late_result", `a tip's handler ${what} after its hold on the tip had ended (another run took it, or it was given up on): the tip may have been handled twice`, {
        channel: tip.channelId,
        event_id: pendingId,
        run: start,
      });
    const succeeded = () => {
      timed();
      release();
      if (!pendingId) return;
      try {
        if (!rt.store.pending.done(pendingId, start)) lateResult("finished");
      } catch (e) {
        // The handler's work is done but the row is still there. It is kept out of the retry pass and removed as soon
        // as the database allows. If the process stops first, the tip is run again at the next start.
        unfinished.set(pendingId, start);
        log.error("tip.bookkeeping_failed", "a tip was handled but couldn't be marked done: it is held and marked on the next pass", { channel: tip.channelId, event_id: pendingId }, e);
      }
    };
    const failed = (e: unknown) => {
      timed();
      release();
      if (pendingId && !entered) {
        // The handler never ran: the database couldn't be locked for it. That isn't one of the tip's runs.
        if (!warned.has(`not-started:${pendingId}`)) {
          warned.add(`not-started:${pendingId}`);
          log.warn("tip.not_started", "a tip's handler couldn't be started (the database was busy); it will be started shortly", { channel: tip.channelId, event_id: pendingId }, e);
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
        const wait = TIP_RETRY_MS[start - 1];
        if (start >= maxStarts || wait === undefined) return void (abandonTip(tip, pendingId, start, { error: errorText(e) }) || lateResult("failed"));
        if (!rt.store.pending.failed(pendingId, start, errorText(e), wait)) return lateResult("failed");
        log.warn("tip.retry_scheduled", "a tip's handler failed; it will be run again", {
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
      if (!(r instanceof Promise)) return void timed();
      if (pendingId) {
        // Keep hold of the tip while the handler runs, but not for ever: a handler that never settles stops being
        // protected, and its tip is started again by whoever finds it.
        const id = pendingId;
        const since = rt.clock.now();
        timer = setInterval(() => {
          if (rt.clock.now() - since > TIP_HANDLER_TIMEOUT_MS) return release(); // the retry pass says so when it takes it
          try {
            if (!rt.store.pending.renew(id, start, TIP_LEASE_MS)) release(); // another run took it, or it was given up on
          } catch {
            // The database was busy: the next renewal, or the hold running out, settles it.
          }
        }, TIP_LEASE_MS / 3);
        runningTips.set(id, { run: start, since, timer });
      }
      // The tracked promise never rejects: both outcomes are handled here, and neither may throw out.
      track(r.then(succeeded, failed).catch((e) => log.error("tip.bookkeeping_failed", "couldn't record a tip's outcome", { channel: tip.channelId, ...(pendingId ? { event_id: pendingId } : {}) }, e)));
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
      fresh = rt.store.pending.accept(id, "tipped", tip.channelId, tip as unknown as Record<string, unknown>, TIP_LEASE_MS);
    } catch (e) {
      // Said once, when it was first held. "failing": it can't be stored for a reason other than a busy database.
      if (alreadyParked) return isBusy(e) ? "waiting" : "failing";
      if (parked.some((t) => t.eventId === id)) return "waiting";
      parked.push(tip);
      if (parked.length > TIP_PARKED_MAX) {
        const lost = parked.shift()!;
        log.error("tip.lost", "too many tips are waiting for the database: the oldest was dropped and NOT counted", { channel: lost.channelId, event_id: lost.eventId, amount: lost.amount });
        onError(new Error("a tip was dropped because the database stayed unavailable"), { where: "tip", channelId: lost.channelId });
      }
      log.error("tip.intake_failed", "a tip couldn't be stored: it is held in memory and tried again every second, and is lost if the bot stops first", { channel: tip.channelId, event_id: id, amount: tip.amount }, e);
      onError(e, { where: "tip", channelId: tip.channelId });
      return "waiting";
    }
    if (!fresh) return "duplicate";
    metrics.event("tipped");
    stats.tips++;
    deliverTip(tip, id, 1);
    return "taken";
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
    rt.joystickApi(chat.channelId, "POST", "/chat/whispers", { username: chat.username, text }).then((r) => {
      note(`whisper answered ${JSON.stringify({ sent: (r as any)?.sent })}`);
      // Accepted but not delivered: the streamer still needs to know where the link is.
      if ((r as any)?.sent === false) hint();
    }).catch((e) => {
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
      const tip = parseTip(ev);
      if (tip && rawTipsLogged < 5 && rt.config.logRawTips) {
        rawTipsLogged++;
        log.info("event.shape", "tip event shape", { type: "tip", shape: describe(ev) });
      }
      if (!tip && isTipEvent(ev)) {
        // A tip is money: one that can't be read must be loud, not one more "unknown event".
        stats.tips_unreadable++;
        metrics.unreadable("tipped");
        const channelId = ev.channel_id ?? ev.channelId;
        log.error("tip.unreadable", "a tip event couldn't be read: the tip was NOT counted", {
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
        if (deliver && tip.eventId) {
          if (takeInTip(forBot) === "duplicate") (stats.tips_dup++, metrics.duplicate("tipped"));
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
        if (deliver) deliverTip(forBot, undefined, 1);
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
    /**
     * Stores the tips that were waiting for the database, and runs again the tips whose handler failed earlier (or
     * never finished, because the process handling them died) and whose wait is over. A running bot calls this every
     * second. Safe to run in several processes on one database: each tip is taken by one of them.
     */
    retryPending() {
      // While the database is locked by something else, every statement waits out its whole timeout with the event
      // loop stopped (nothing else runs: no renewals, no chat). So the pass ends at the first sign of it, and the next
      // one, a second later, starts over.
      const sayBusy = (e?: unknown) => {
        if (!busySaid) log.warn("tip.retry_waiting", "the database is busy: waiting tips are looked at again shortly", { held: parked.length || undefined }, e);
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
        if (outcome !== "failing") continue;
        parked.push(head);
        // Still said now and then: it is lost if the bot stops, and somebody has to look at why.
        if (rt.clock.now() - failingSaidAt >= 60_000) {
          failingSaidAt = rt.clock.now();
          log.error("tip.intake_failing", "a tip held in memory still can't be stored, and not because the database is busy: it is lost if the bot stops", { channel: head.channelId, event_id: head.eventId, held: parked.length });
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
          if (rt.clock.now() - mine.since <= TIP_HANDLER_TIMEOUT_MS) continue;
          clearInterval(mine.timer);
          runningTips.delete(row.id);
          log.warn("tip.handler_slow", "a tip's handler is still running after the time limit: the tip is started again", { channel: row.channelId, event_id: row.id, run: mine.run });
        }
        const tip = row.payload as unknown as Tip;
        try {
          if (row.type !== "tipped" || !def.onTip) {
            // Not this bot's to handle as it is built now. Kept, looked at again in an hour, and said once.
            rt.store.pending.postpone(row.id, NO_HANDLER, 3_600_000);
            if (!warned.has(row.type)) (warned.add(row.type), log.warn("pending.unhandled", "stored events have no handler in this bot; they are kept for 30 days", { type: row.type.slice(0, 40) }));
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
            log.info("tip.dropped_blocked", "a waiting tip was dropped: its viewer has been blocked since", { channel: tip.channelId, event_id: row.id });
            continue;
          }
          if (!rt.store.pending.claim(row, TIP_LEASE_MS)) continue; // another process, or another pass, took it
          stats.tips_retried++;
          metrics.retried("tipped");
          deliverTip(tip, row.id, row.attempts + 1, row.receivedAt);
        } catch (e) {
          if (busy(e)) return;
          // One row that can't be dealt with must not stop the others being looked at.
          log.error("tip.retry_failed", "a waiting tip couldn't be looked at; it stays where it is", { channel: row.channelId, event_id: row.id }, e);
        }
      }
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
