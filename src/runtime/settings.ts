import type { Messages } from "./messages";
import { hasLink } from "./safety/safe-text";
import type { Tuning } from "./tuning";
// Settings a streamer can change on the control page. Bots declare theirs; the SDK adds channel-wide ones.

export type SettingDef =
  | { type: "number"; label: string; help?: string; default: number; min: number; max: number; step?: number }
  | { type: "boolean"; label: string; help?: string; default: boolean }
  /**
   * One of a fixed list. Give every option a `preview` (a path on the bot's own site, like "/overlay?theme=x&preview=1",
   * to a page that shows that option by itself) and the control page shows the options as cards with that page playing
   * live in each, instead of a dropdown. `previewSize` is that page's size in pixels, so the cards keep its shape.
   */
  | {
      type: "select";
      label: string;
      help?: string;
      default: string;
      options: readonly { value: string; label: string; preview?: string }[];
      previewSize?: { width: number; height: number };
    }
  /**
   * One line of streamer-written text (a greeting template, a list). Trusted, since only the streamer can set it,
   * but still kept to one line with no links. `pattern` (regex source, whole value) is checked when saving.
   */
  | { type: "text"; label: string; help?: string; default: string; maxLength: number; pattern?: string; patternHelp?: string }
  /**
   * A colour, shown on the control page as a colour picker. Always "#rrggbb", lower case: the default must be written
   * that way too. A value that isn't one is refused when saving, and a bad stored value falls back to the default.
   */
  | { type: "color"; label: string; help?: string; default: string };

export type SettingsSchema = Record<string, SettingDef>;

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** A text setting as one clean line, capped at its length. */
const oneLine = (v: string, max: number) => [...v.normalize("NFC").replace(INVISIBLE, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("");

const COLOR = /^#[0-9a-f]{6}$/i;
/** A colour as "#rrggbb" in lower case, or null if it isn't one (no names, no short "#rgb", no alpha). */
export const hexColor = (v: unknown): string | null => (typeof v === "string" && COLOR.test(v.trim()) ? v.trim().toLowerCase() : null);

const textProblem = (def: Extract<SettingDef, { type: "text" }>, v: string): string | null => {
  if (hasLink(v)) return "links aren't allowed";
  if (def.pattern && !new RegExp(`^(?:${def.pattern})$`).test(v)) return def.patternHelp ?? "that value isn't allowed";
  return null;
};

export type SettingsValues<S extends SettingsSchema> = {
  [K in keyof S]: S[K] extends { type: "number" } ? number : S[K] extends { type: "boolean" } ? boolean : string;
};

/**
 * The settings the SDK adds: the channel-wide command limit, and (with web control on) whether mods can get the control
 * link. Labels come from the bot's messages, bounds from its tuning.
 */
export function builtInSettings(
  m: Pick<Messages["settings"], "commandsPerMinuteLabel" | "commandsPerMinuteHelp" | "modsGetControlLinkLabel" | "modsGetControlLinkHelp">,
  t: Pick<Tuning, "commandsPerMinuteDefault" | "commandsPerMinuteMax">,
  webControl: boolean,
): SettingsSchema {
  return {
    channelCommandsPerMinute: {
      type: "number",
      label: m.commandsPerMinuteLabel,
      help: m.commandsPerMinuteHelp,
      default: t.commandsPerMinuteDefault,
      min: 1,
      max: t.commandsPerMinuteMax,
    },
    ...(webControl ? { modsGetControlLink: { type: "boolean", label: m.modsGetControlLinkLabel, help: m.modsGetControlLinkHelp, default: false } as const } : {}),
  };
}

/** Coerces one stored or submitted value to its definition, falling back to the default. */
function coerce(def: SettingDef, v: unknown): number | boolean | string {
  switch (def.type) {
    case "number": {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (!Number.isFinite(n)) return def.default;
      const stepped = def.step ? Math.round(n / def.step) * def.step : n;
      return Math.min(def.max, Math.max(def.min, stepped));
    }
    case "boolean":
      return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : def.default;
    case "select":
      return def.options.some((o) => o.value === v) ? (v as string) : def.default;
    case "color":
      return hexColor(v) ?? def.default;
    case "text": {
      if (typeof v !== "string") return def.default;
      const line = oneLine(v, def.maxLength);
      return line && !textProblem(def, line) ? line : def.default;
    }
  }
}

/** Why a submitted value can't be saved (for the control page), or null. Only text and colour settings can be refused. */
export function settingsError(schema: SettingsSchema, values: Record<string, unknown>): string | null {
  for (const [key, def] of Object.entries(schema)) {
    const v = values[key];
    if (def.type === "color" && v !== undefined) {
      if (!hexColor(v)) return `${def.label}: pick a colour (like #ff3d8b).`;
      continue;
    }
    if (def.type !== "text" || typeof v !== "string") continue;
    const line = oneLine(v, def.maxLength);
    if (!line) return `${def.label}: can't be empty.`;
    const problem = textProblem(def, line);
    if (problem) return `${def.label}: ${problem}.`;
  }
  return null;
}

/** Every key in the schema, from stored values where valid, else defaults. Unknown keys are dropped. */
export function resolveSettings<S extends SettingsSchema>(schema: S, stored: Record<string, unknown>): SettingsValues<S> {
  const out: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(schema)) out[key] = coerce(def, stored[key]);
  return out as SettingsValues<S>;
}
