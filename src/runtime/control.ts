// Control: what a streamer (and, where allowed, their mods) can do to the bot in their channel, apart from how they
// reach it. The core is a set of actions: the SDK's own (settings, pause, blocking viewers, replacing the access
// link) and the bot's. Transports expose them, each optional: the web API (src/web/control.ts, for a page or any HTTP
// client such as a Discord bot), chat commands (the pipeline), or your own code calling `run` in the same process.
import { usage, type Arg, type ArgKind, type ArgsOf } from "./commands";
import { usernameShaped, ViewerInput } from "./safety/safe-text";
import { resolveSettings, settingsError, type SettingDef, type SettingsSchema, type SettingsValues } from "./settings";
import type { Messages } from "./messages";
import type { ChannelCtx } from "./types";

/** Who is acting, as the transport established it. `via` names the transport ("web", "chat", "discord"...). */
export type Actor = { role: "streamer" | "mod"; name?: string; via: string };

/** What an action answers. `message` is for the person acting; `data` for a page or other client. */
export type ControlResult<D = unknown> = { ok: true; message?: string; data?: D } | { ok: false; message: string; code?: "not_found" | "not_allowed" | "bad_arguments" | "failed" };

export type ActionCtx<S extends SettingsSchema> = ChannelCtx<S> & { actor: Actor };

/** One action a bot adds. Its arguments use the same kinds as commands, so chat can parse them and the web can check them. */
export type ActionDef<S extends SettingsSchema = SettingsSchema, A extends readonly Arg[] = readonly Arg[], D = unknown> = {
  /** One line, for a page, help, or a client building its own commands from the list. */
  what: string;
  args?: A;
  /** Who may run it: "streamer" (default) or "mods" (the streamer too). */
  who?: "streamer" | "mods";
  /** Only reads: changes nothing (a page's state, a list). */
  readOnly?: boolean;
  run(ctx: ActionCtx<S>, args: ArgsOf<{ args: A }>): ControlResult<D> | Promise<ControlResult<D>>;
};

/** Declares an action with its argument types kept, for `run` and for typed clients. */
export const action = <S extends SettingsSchema = SettingsSchema, const A extends readonly Arg[] = readonly [], D = unknown>(def: ActionDef<S, A, D>) => def;

/** How an action is described to transports and clients (no functions). */
export type ActionInfo = { id: string; what: string; args: { name: string; kind: ArgKind; optional: boolean; label?: string }[]; who: "streamer" | "mods"; readOnly: boolean; builtIn: boolean };

export type SettingField = SettingDef & { key: string; group: string };

/** What the built-in `view` action returns: everything a control page or client needs to draw the channel's state. */
export type ControlView = {
  channelId: string;
  /** The start of the channel's id, as log lines carry it: quotable in a bug report. */
  supportCode: string;
  bot: { name: string; emoji: string; slug: string };
  paused: boolean;
  canWhisper: boolean;
  blocked: { username: string; blockedAt: number }[];
  fields: SettingField[];
  values: Record<string, number | boolean | string>;
  links: { label: string; url: string; help?: string }[];
  actions: ActionInfo[];
};

/** The built-in actions' ids. */
export const BUILTIN_ACTIONS = ["view", "settings.set", "pause", "resume", "block", "unblock", "access.replace"] as const;
export type BuiltinAction = (typeof BUILTIN_ACTIONS)[number];

/**
 * A setting's value as typed (in chat, or by a client that only has text): "30" for a number, "on"/"off" for a switch.
 * Anything else is left as it is, for the settings check to accept or refuse.
 */
function fromText(def: SettingDef, v: unknown): unknown {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (def.type === "number") return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : v;
  if (def.type === "boolean") {
    if (/^(on|true|yes|1)$/i.test(s)) return true;
    if (/^(off|false|no|0)$/i.test(s)) return false;
  }
  if (def.type === "color" && /^#?[0-9a-f]{6}$/i.test(s)) return `#${s.replace(/^#/, "").toLowerCase()}`;
  return v;
}

/** A short, quotable form of a channel id. */
export const supportCode = (channelId: string) => channelId.slice(0, 8).toLowerCase();

export type ControlCore = ReturnType<typeof createControl>;

/**
 * The control core for one bot. `deps` are the bot's runtime pieces; `actions` the bot's own; `who` overrides who may
 * run each action (built-in or the bot's).
 */
export function createControl<S extends SettingsSchema>(deps: {
  bot: { name: string; emoji: string; slug: string };
  channel(channelId: string): ChannelCtx<S>;
  isInstalled(channelId: string): boolean;
  store: {
    channels: {
      find(channelId: string): { channelId: string; paused: boolean; scope: string | null; values: Record<string, unknown> } | undefined;
      get(channelId: string): { channelId: string; paused: boolean; scope: string | null; values: Record<string, unknown>; controlSecret: string };
      setPaused(channelId: string, paused: boolean): unknown;
      setValues(channelId: string, values: Record<string, unknown>): unknown;
      resetSecret(channelId: string): string;
    };
    blocks: { list(channelId: string): { username: string; blockedAt: number }[]; add(channelId: string, username: string): unknown; remove(channelId: string, username: string): unknown };
  };
  schema: SettingsSchema;
  groups: Record<string, string>;
  whisperScope: string;
  links?(channelId: string): { label: string; url: string; help?: string }[];
  /** Present when the web transport is on: the channel's access link. */
  accessLink?(secret: string): string;
  actions?: Record<string, ActionDef<S, any, any>>;
  who?: Partial<Record<string, "streamer" | "mods">>;
  /** What the actions answer. */
  messages: Messages["control"];
  /** How a refused setting is worded (the bot's `messages.settings.errors`). */
  settingErrors?: Messages["settings"]["errors"];
  /** The bot was paused or resumed in a channel (only when that changed). */
  onPaused?(channelId: string, paused: boolean): void;
}) {
  const m = deps.messages;
  const own = deps.actions ?? {};
  for (const id of Object.keys(own)) {
    if ((BUILTIN_ACTIONS as readonly string[]).includes(id)) throw new Error(`control action "${id}" is one of the SDK's own`);
    if (!/^[A-Za-z][\w.-]*$/.test(id)) throw new Error(`control action "${id}": ids are a letter, then letters, digits, _ . or -`);
  }
  for (const id of Object.keys(deps.who ?? {}))
    if (!Object.hasOwn(own, id) && !(BUILTIN_ACTIONS as readonly string[]).includes(id)) throw new Error(`control.who: there's no action "${id}"`);

  const builtinInfo: Record<BuiltinAction, Omit<ActionInfo, "id" | "builtIn">> = {
    view: { what: m.what.view, args: [], who: "streamer", readOnly: true },
    "settings.set": { what: m.what["settings.set"], args: [], who: "streamer", readOnly: false },
    pause: { what: m.what.pause, args: [], who: "streamer", readOnly: false },
    resume: { what: m.what.resume, args: [], who: "streamer", readOnly: false },
    block: { what: m.what.block, args: [{ name: "username", kind: "user", optional: false }], who: "streamer", readOnly: false },
    unblock: { what: m.what.unblock, args: [{ name: "username", kind: "user", optional: false }], who: "streamer", readOnly: false },
    "access.replace": { what: m.what["access.replace"], args: [], who: "streamer", readOnly: false },
  };
  const available = (id: string) => id !== "access.replace" || !!deps.accessLink;

  function list(): ActionInfo[] {
    const out: ActionInfo[] = [];
    for (const id of BUILTIN_ACTIONS) if (available(id)) out.push({ id, ...builtinInfo[id], who: deps.who?.[id] ?? builtinInfo[id].who, builtIn: true });
    for (const [id, a] of Object.entries(own))
      out.push({
        id,
        what: a.what,
        args: (a.args ?? []).map((x: Arg) => ({ name: x.name, kind: x.kind, optional: x.optional, ...(x.label ? { label: x.label } : {}) })),
        who: deps.who?.[id] ?? a.who ?? "streamer",
        readOnly: !!a.readOnly,
        builtIn: false,
      });
    return out;
  }

  const allowed = (info: ActionInfo, actor: Actor) => actor.role === "streamer" || info.who === "mods";

  function view(channelId: string): ControlView {
    const row = deps.store.channels.get(channelId);
    return {
      channelId,
      supportCode: supportCode(channelId),
      bot: deps.bot,
      paused: row.paused,
      canWhisper: !!row.scope?.split(/\s+/).includes(deps.whisperScope),
      blocked: deps.store.blocks.list(channelId),
      fields: Object.entries(deps.schema).map(([key, d]) => ({ ...d, key, group: deps.groups[key] ?? deps.bot.name })) as SettingField[],
      values: resolveSettings(deps.schema, row.values) as Record<string, number | boolean | string>,
      links: deps.links?.(channelId) ?? [],
      actions: list(),
    };
  }

  /** Checks raw arguments (from JSON, or already parsed from chat) against an action's declared kinds. */
  function checkArgs(args: readonly Arg[], raw: Record<string, unknown>): Record<string, unknown> | null {
    const out: Record<string, unknown> = {};
    for (const a of args) {
      const v = raw[a.name];
      if (v === undefined || v === null || v === "") {
        if (!a.optional) return null;
        out[a.name] = undefined;
        continue;
      }
      if (v instanceof ViewerInput) {
        out[a.name] = v;
        continue;
      }
      switch (a.kind) {
        case "number":
        case "amount":
        case "length":
        case "percent": {
          const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
          if (!Number.isInteger(n) || n < (a.kind === "number" ? 1 : 0)) return null;
          out[a.name] = n;
          break;
        }
        case "user": {
          const name = typeof v === "string" ? usernameShaped(v.replace(/^@/, "")) : null;
          if (!name) return null;
          out[a.name] = name;
          break;
        }
        case "word":
        case "text":
          if (typeof v !== "string") return null;
          out[a.name] = new ViewerInput(v);
          break;
      }
    }
    return out;
  }

  /**
   * Runs an action for a channel, as `actor`. Never throws and never rejects: any failure, in the SDK's own checks or
   * in a bot's action, is reported as `failed` (and handed to `onFailure` for logging).
   */
  async function run(channelId: string, actor: Actor, id: string, rawArgs: Record<string, unknown> = {}, onFailure?: (e: unknown) => void): Promise<ControlResult> {
    try {
      if (!deps.isInstalled(channelId)) return { ok: false, message: m.notInstalled, code: "not_found" };
      const info = list().find((a) => a.id === id);
      if (!info) return { ok: false, message: m.noAction({ id }), code: "not_found" };
      if (!allowed(info, actor)) return { ok: false, message: m.notAllowed, code: "not_allowed" };
      switch (id as BuiltinAction) {
        case "view":
          return { ok: true, data: view(channelId) };
        case "settings.set": {
          const values = rawArgs.values;
          if (!values || typeof values !== "object" || Array.isArray(values)) return { ok: false, message: m.giveSettings, code: "bad_arguments" };
          const unknown = Object.keys(values).filter((k) => !Object.hasOwn(deps.schema, k));
          if (unknown.length) return { ok: false, message: m.noSetting({ key: unknown[0]! }), code: "bad_arguments" };
          const known = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fromText(deps.schema[k]!, v)]));
          const error = settingsError(deps.schema, known, deps.settingErrors);
          if (error) return { ok: false, message: error, code: "bad_arguments" };
          const row = deps.store.channels.get(channelId);
          deps.store.channels.setValues(channelId, resolveSettings(deps.schema, { ...row.values, ...known }));
          return { ok: true, message: m.saved, data: view(channelId) };
        }
        case "pause":
        case "resume": {
          const was = !!deps.store.channels.find(channelId)?.paused;
          deps.store.channels.setPaused(channelId, id === "pause");
          if (was !== (id === "pause")) deps.onPaused?.(channelId, id === "pause");
          return { ok: true, message: id === "pause" ? m.paused : m.resumed, data: view(channelId) };
        }
        case "block":
        case "unblock": {
          const raw = rawArgs.username;
          const name = typeof raw === "string" ? usernameShaped(raw.replace(/^@/, "")) : raw instanceof ViewerInput ? usernameShaped(raw.raw.replace(/^@/, "")) : null;
          if (!name) return { ok: false, message: m.badUsername, code: "bad_arguments" };
          if (id === "block") deps.store.blocks.add(channelId, name);
          else deps.store.blocks.remove(channelId, name);
          return { ok: true, message: id === "block" ? m.blocked({ username: name }) : m.unblocked({ username: name }), data: view(channelId) };
        }
        case "access.replace": {
          const secret = deps.store.channels.resetSecret(channelId);
          return { ok: true, message: m.accessReplaced, data: { secret, url: deps.accessLink!(secret) } };
        }
      }
      const a = own[id]!;
      const args = checkArgs(a.args ?? [], rawArgs);
      if (!args) return { ok: false, message: m.usage({ line: usage({ trigger: id, args: a.args ?? [] }, "chat") }), code: "bad_arguments" };
      const ctx: ActionCtx<S> = { ...deps.channel(channelId), actor };
      return await a.run(ctx, args as never);
    } catch (e) {
      try {
        onFailure?.(e);
      } catch {
        // The failure is already being reported to the caller; a reporter that fails too changes nothing.
      }
      return { ok: false, message: m.failed, code: "failed" };
    }
  }

  return { run, list, view, allowed };
}

export type { SettingsValues };
