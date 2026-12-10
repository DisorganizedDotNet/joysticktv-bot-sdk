/**
 * Chat commands. A bot decides what its commands are: their triggers (`!redeem`, `!points board`, `!lb`), who may use
 * them, their arguments and where they answer. The SDK spots them in chat, parses the arguments, checks roles,
 * cooldowns and rate limits, and delivers the reply. Nothing is required and nothing is added behind the bot's back.
 *
 * Plain data (no server imports), so a bot's web pages can render its commands table from the same definitions.
 */
import { usernameShaped, ViewerInput } from "./safety/safe-text";

export type ArgKind = "number" | "amount" | "length" | "percent" | "user" | "word" | "text";

/** One argument. `label` is what usage lines show (defaults to `name`). */
export type Arg<N extends string = string, K extends ArgKind = ArgKind, O extends boolean = boolean> = {
  readonly name: N;
  readonly kind: K;
  readonly optional: O;
  readonly label?: string;
};

const make =
  <K extends ArgKind>(kind: K) =>
  <const N extends string>(name: N, label?: string): Arg<N, K, false> => ({ name, kind, optional: false, ...(label ? { label } : {}) });

/** An item number: `3` or `#3`. */
export const number = make("number");
/** A whole number of tokens or points: `500` or `1,000`. */
export const amount = make("amount");
/** A length of time with its unit: `10m`, `90min`, `1h`. The value is in minutes. */
export const length = make("length");
/** A percentage with its sign: `30%`. */
export const percent = make("percent");
/** A username-shaped name (a leading @ is fine). The value is the name as typed, without the @. */
export const user = make("user");
/** Any single word. */
export const word = make("word");
/** Everything left in the message. Only allowed last. */
export const text = make("text");
/** Makes an argument optional: it's used only when the next word fits it. */
export const optional = <N extends string, K extends ArgKind>(a: Arg<N, K, false>): Arg<N, K, true> => ({ ...a, optional: true });

export type Who = "everyone" | "subscribers" | "mods" | "streamer";
export type ReplyMode = "chat" | "whisper";

export type CommandDef = {
  /**
   * What starts it: one or more words, the first beginning with the command character (e.g. `!redeem` or
   * `!points board`). Matched case-insensitively against the start of a message; when several match, the longest wins,
   * so `!points` and `!points board` can both exist.
   */
  trigger: string;
  /** One line for the commands table and the help reply. */
  what: string;
  args?: readonly Arg[];
  /** Default everyone. Mods includes the streamer; subscribers includes mods. */
  who?: Who;
  /** Where `ctx.reply` goes. A whispered reply falls back to chat if the whisper can't be sent. */
  reply: ReplyMode;
  /**
   * Runs, and its replies go out, even while the streamer has paused the bot. For commands that help the streamer
   * get the bot back (a control link, help); off by default.
   */
  whilePaused?: boolean;
  /** Seconds a viewer waits between uses (the streamer can tune it when control is on). Mods are exempt. */
  cooldown?: number;
  /** Seconds between uses for the whole channel, everyone included. Only for commands that reply in chat. */
  channelCooldown?: number;
  /** False: doesn't count toward the channel's commands-per-minute cap (e.g. bids, so a bidding war isn't cut off). */
  channelLimit?: boolean;
};

/** A bot's commands, by id. The id names the handler, the cooldown setting and the metrics; the trigger is what's typed. */
export type Commands = Record<string, CommandDef>;

export type CommandSpec<C extends Commands = Commands> = {
  commands: C;
  /**
   * A command to run instead when a message starts with one of the bot's command words but matches nothing (a typo, or
   * a known trigger with arguments that don't fit when the bot would rather show help). Optional: without it, a
   * trigger whose arguments don't fit answers with its usage line, and anything else is ignored.
   */
  onUnmatched?: keyof C & string;
};

const TRIGGER_WORD = /^\S+$/;

/** A trigger's words, lower case. */
export const triggerWords = (trigger: string) => trigger.trim().toLowerCase().split(/\s+/);

/** Declares a bot's commands. Throws on a definition that can't work, so a mistake fails at startup and in tests. */
export function defineCommands<const C extends Commands>(commands: C, opts: { onUnmatched?: keyof C & string } = {}): CommandSpec<C> {
  const seen = new Map<string, string>();
  for (const [id, c] of Object.entries(commands)) {
    if (!/^[A-Za-z][\w-]*$/.test(id)) throw new Error(`command "${id}": ids are a letter, then letters, digits, _ or -`);
    const words = triggerWords(c.trigger ?? "");
    if (!c.trigger || !words.every((w) => TRIGGER_WORD.test(w))) throw new Error(`command "${id}": needs a trigger, e.g. "!${id}"`);
    if (/^[\p{L}\p{N}]/u.test(words[0]!)) throw new Error(`command "${id}": a trigger starts with a command character, e.g. "!${words[0]}"`);
    const key = words.join(" ");
    if (seen.has(key)) throw new Error(`commands "${seen.get(key)}" and "${id}" have the same trigger "${key}"`);
    seen.set(key, id);
    if (c.reply !== "chat" && c.reply !== "whisper") throw new Error(`command "${id}": say whether it replies in "chat" or by "whisper"`);
    // A channel cooldown shares one public answer with everyone; a whispered answer reaches only the asker, so other
    // viewers asking in that window would get nothing at all.
    if (c.channelCooldown && c.reply === "whisper") throw new Error(`command "${id}": a whispered reply can't have a channel cooldown`);
    const args = c.args ?? [];
    args.forEach((a, i) => {
      if (a.kind === "text" && i !== args.length - 1) throw new Error(`command "${id}": a text argument must come last`);
    });
  }
  if (opts.onUnmatched !== undefined && !Object.hasOwn(commands, opts.onUnmatched)) throw new Error(`onUnmatched: there's no command "${opts.onUnmatched}"`);
  return { commands, ...(opts.onUnmatched !== undefined ? { onUnmatched: opts.onUnmatched } : {}) };
}

/** A command in the `!word verb` style: everything about it but the trigger. `""` as the verb is the bare `!word`. */
export type VerbDef = Omit<CommandDef, "trigger">;

/**
 * One way to lay out commands, not the only one: every command is `!<word> <verb>`, and the verb `""` is the bare
 * `!<word>`. Returns the same spec `defineCommands` does, with ids being the verbs (the bare one's id is `bare`
 * unless `bareId` says otherwise).
 *
 *   wordCommands("points", { "": { what: "Your balance", reply: "whisper" }, board: { what: "Top 5", reply: "chat" } })
 */
export function wordCommands<const V extends Record<string, VerbDef>, const B extends string = "bare">(
  word: string,
  verbs: V,
  opts: { prefix?: string; bareId?: B; onUnmatched?: string } = {},
): CommandSpec<{ [K in keyof V as K extends "" ? B : K & string]: V[K] & { trigger: string } }> {
  const bang = `${opts.prefix ?? "!"}${word.toLowerCase()}`;
  const out: Commands = {};
  for (const [verb, v] of Object.entries(verbs)) out[verb === "" ? (opts.bareId ?? "bare") : verb] = { ...v, trigger: verb === "" ? bang : `${bang} ${verb}` };
  return defineCommands(out, opts.onUnmatched ? { onUnmatched: opts.onUnmatched } : {}) as any;
}

// ---------- argument values ----------

type ValueOf<K extends ArgKind> = K extends "number" | "amount" | "length" | "percent" ? number : K extends "user" ? string : ViewerInput;
type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type ArgsOf<C extends { args?: readonly Arg[] }> = C["args"] extends readonly Arg[]
  ? Simplify<{ [A in C["args"][number] as A["name"]]: A["optional"] extends true ? ValueOf<A["kind"]> | undefined : ValueOf<A["kind"]> }>
  : {};

const LENGTH = /^(\d{1,4})(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i;

function parseOne(kind: ArgKind, token: string): unknown {
  switch (kind) {
    case "number": {
      const m = /^#?(\d{1,9})$/.exec(token);
      const n = m ? Number(m[1]) : 0;
      return n >= 1 ? n : undefined;
    }
    case "amount":
      return /^(\d{1,9}|\d{1,3}(,\d{3}){1,2})$/.test(token) ? Number(token.replaceAll(",", "")) : undefined;
    case "length": {
      const m = LENGTH.exec(token);
      if (!m) return undefined;
      return Number(m[1]) * (m[2]!.toLowerCase().startsWith("h") ? 60 : 1);
    }
    case "percent": {
      const m = /^(\d{1,3})%$/.exec(token);
      return m ? Number(m[1]) : undefined;
    }
    case "user":
      return usernameShaped(token.replace(/^@/, "")) ?? undefined;
    case "word":
      return new ViewerInput(token);
    case "text":
      return undefined; // handled by parseArgs: it takes the rest of the message
  }
}

/** Matches the words after the trigger to the arguments. Null when they don't fit. */
export function parseArgs(spec: { args?: readonly Arg[] }, tokens: string[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  let i = 0;
  for (const a of spec.args ?? []) {
    if (a.kind === "text") {
      const rest = tokens.slice(i).join(" ");
      i = tokens.length;
      if (!rest && !a.optional) return null;
      out[a.name] = rest ? new ViewerInput(rest) : undefined;
      continue;
    }
    const token = tokens[i];
    const value = token === undefined ? undefined : parseOne(a.kind, token);
    if (value === undefined) {
      if (!a.optional) return null;
      out[a.name] = undefined;
      continue;
    }
    out[a.name] = value;
    i++;
  }
  return i === tokens.length ? out : null;
}

/**
 * Finds the command a message starts with: the longest trigger whose words begin the message. Returns its id and the
 * words after it, or null.
 */
export function matchCommand(spec: CommandSpec, message: string): { id: string; tokens: string[] } | null {
  const words = message.trim().split(/\s+/);
  const lower = words.map((w) => w.toLowerCase());
  let best: { id: string; length: number } | null = null;
  for (const [id, c] of Object.entries(spec.commands)) {
    const t = triggerWords(c.trigger);
    if (t.length > lower.length || (best && t.length <= best.length)) continue;
    if (t.every((w, i) => lower[i] === w)) best = { id, length: t.length };
  }
  return best ? { id: best.id, tokens: words.slice(best.length) } : null;
}

/** Whether a message starts with the first word of any of the bot's triggers (for `onUnmatched`). */
export const startsWithCommandWord = (spec: CommandSpec, message: string) => {
  const first = message.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return Object.values(spec.commands).some((c) => triggerWords(c.trigger)[0] === first);
};

// ---------- usage lines and the commands table ----------

/**
 * `!song add <position> <title>`. In chat, placeholders are plain words (`!song add position title`): Joystick drops
 * anything that looks like an HTML tag. Optional arguments are in [brackets] either way.
 */
export function usage(c: Pick<CommandDef, "trigger" | "args">, style: "chat" | "docs" = "docs"): string {
  const args = (c.args ?? []).map((a) => {
    const label = a.label ?? a.name;
    return a.optional ? `[${label}]` : style === "chat" ? label : `<${label}>`;
  });
  return [c.trigger.trim(), ...args].join(" ");
}

export type CommandRow = { usage: string; who: Who; reply: ReplyMode; what: string };

/** The commands table for a bot's web pages, in the order declared, then `extra` rows (e.g. Joystick's own `!tip`). */
export function commandDocs<C extends Commands>(spec: CommandSpec<C>, extra: CommandRow[] = []): CommandRow[] {
  return [...Object.values(spec.commands as Commands).map((c) => ({ usage: usage(c), who: c.who ?? "everyone", reply: c.reply, what: c.what })), ...extra];
}
