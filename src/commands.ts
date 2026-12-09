/**
 * The chat command grammar every bot shares: `!<word> <verb> [args]`, one word per bot.
 *
 * A bot declares its verbs here as plain data (no server imports), so its Astro pages can render the commands table
 * from the same definitions the bot runs. The kit adds `help`, `overlay` and `control` to every bot, routes each verb,
 * parses its arguments, checks who may use it, applies cooldowns, and sends the reply to chat or by whisper.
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

/** An item number as the bot prints it: `3` or `#3`. */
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

export type Who = "everyone" | "mods" | "streamer";
export type ReplyMode = "chat" | "whisper";

export type VerbSpec = {
  /** One line for the commands table and the help reply. */
  what: string;
  args?: readonly Arg[];
  /** Default everyone. Mods includes the streamer. */
  who?: Who;
  /** Where `ctx.reply` goes. Standard verbs have a default (see `defaultReply`); other verbs must say. */
  reply?: ReplyMode;
  /** Seconds a viewer waits between uses (the streamer can tune it on the control page). Mods are exempt. */
  cooldown?: number;
  /** Seconds between uses for the whole channel, everyone included. Only for verbs that reply in chat. */
  channelCooldown?: number;
  /** False: doesn't count toward the channel's commands-per-minute cap (e.g. bids, so a bidding war isn't cut off). */
  channelLimit?: boolean;
};

/** `status` is the bare `!<word>`: what's happening in the channel right now. */
export type Verbs = { status: VerbSpec } & Record<string, VerbSpec>;

export type CommandSpec<V extends Verbs = Verbs> = {
  verbs: V;
  /** Whether the bot has an OBS overlay (adds `!<word> overlay`). */
  overlay: boolean;
};

/** Verbs the kit provides on every bot. A bot can't define these. */
export const BUILTIN_VERBS = ["help", "overlay", "control"] as const;

/**
 * Whisper anything only the person asking needs; post in chat anything that changes what everyone sees.
 * Leaderboards go to chat (they're for showing off).
 */
const STANDARD_REPLY: Record<string, ReplyMode> = { status: "whisper", stats: "whisper", list: "whisper", show: "whisper", board: "chat" };

export function defaultReply(verb: string, spec: VerbSpec): ReplyMode | undefined {
  return spec.reply ?? STANDARD_REPLY[verb] ?? (spec.who && spec.who !== "everyone" ? "chat" : undefined);
}

/** Declares a bot's verbs. Throws on a definition the grammar doesn't allow, so a mistake fails at startup and in tests. */
export function defineCommands<const V extends Verbs>(verbs: V, opts: { overlay: boolean }): CommandSpec<V> {
  for (const [verb, spec] of Object.entries(verbs)) {
    if (!/^[a-z]+$/.test(verb)) throw new Error(`verb "${verb}": lowercase letters only`);
    if ((BUILTIN_VERBS as readonly string[]).includes(verb)) throw new Error(`verb "${verb}" is built into the kit`);
    if (!defaultReply(verb, spec)) throw new Error(`verb "${verb}": say whether it replies in chat or by whisper`);
    // A channel cooldown shares one public answer with everyone; a whispered answer reaches only the asker, so other
    // viewers asking in that window would get nothing at all.
    if (spec.channelCooldown && defaultReply(verb, spec) === "whisper") throw new Error(`verb "${verb}": a whispered reply can't have a channel cooldown`);
    const args = spec.args ?? [];
    args.forEach((a, i) => {
      if (a.kind === "text" && i !== args.length - 1) throw new Error(`verb "${verb}": a text argument must come last`);
    });
    if (verb === "status" && args.length) throw new Error(`the bare command takes no arguments`);
  }
  return { verbs, overlay: opts.overlay };
}

// ---------- argument values ----------

type ValueOf<K extends ArgKind> = K extends "number" | "amount" | "length" | "percent" ? number : K extends "user" ? string : ViewerInput;
type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type ArgsOf<V extends VerbSpec> = V["args"] extends readonly Arg[]
  ? Simplify<{ [A in V["args"][number] as A["name"]]: A["optional"] extends true ? ValueOf<A["kind"]> | undefined : ValueOf<A["kind"]> }>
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

/** Matches the words after the verb to its arguments. Null when they don't fit (the kit then whispers the usage line). */
export function parseArgs(spec: VerbSpec, tokens: string[]): Record<string, unknown> | null {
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

// ---------- usage lines and the commands table ----------

/**
 * `!dare add <goal> <dare>`. In chat, placeholders are plain words (`!dare add goal dare`): Joystick drops anything
 * that looks like an HTML tag. Optional arguments are in [brackets] either way.
 */
export function usage(word: string, verb: string, spec: VerbSpec, style: "chat" | "docs" = "docs"): string {
  const args = (spec.args ?? []).map((a) => {
    const label = a.label ?? a.name;
    return a.optional ? `[${label}]` : style === "chat" ? label : `<${label}>`;
  });
  return [`!${word}`, verb === "status" ? "" : verb, ...args].filter(Boolean).join(" ");
}

export type CommandRow = { usage: string; who: "Everyone" | "Streamer & mods" | "Streamer"; reply: "Chat" | "Whisper"; what: string };

const whoLabel = (who: Who | undefined): CommandRow["who"] => (who === "streamer" ? "Streamer" : who === "mods" ? "Streamer & mods" : "Everyone");
const replyLabel = (r: ReplyMode | undefined): CommandRow["reply"] => (r === "chat" ? "Chat" : "Whisper");

/** The built-in verbs, as table rows. */
export function builtinRows(word: string, spec: CommandSpec): { help: CommandRow; rest: CommandRow[] } {
  return {
    help: { usage: `!${word} help`, who: "Everyone", reply: "Whisper", what: "Lists the commands" },
    rest: [
      ...(spec.overlay ? [{ usage: `!${word} overlay`, who: "Streamer & mods", reply: "Whisper", what: "The OBS overlay link" } as const] : []),
      { usage: `!${word} control`, who: "Streamer & mods", reply: "Whisper", what: "Whispers your private control page link. Mods get it only if you turn on \"Mods can get this control link\"; turning that off doesn't take back a link a mod already has, so use \"Reset control link\" on the control page for that" },
    ],
  };
}

/**
 * The commands table for a bot's page and the hub: bare command, help, the bot's verbs in order, overlay, control,
 * then `extra` rows (e.g. Joystick's own `!tip` when the bot reads it).
 */
export function commandDocs(word: string, spec: CommandSpec, extra: CommandRow[] = []): CommandRow[] {
  const { status, ...rest } = spec.verbs;
  const row = (verb: string, v: VerbSpec): CommandRow => ({ usage: usage(word, verb, v), who: whoLabel(v.who), reply: replyLabel(defaultReply(verb, v)), what: v.what });
  const builtins = builtinRows(word, spec);
  return [row("status", status), builtins.help, ...Object.entries(rest).map(([verb, v]) => row(verb, v)), ...builtins.rest, ...extra];
}
