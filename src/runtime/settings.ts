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

const textProblem = (def: Extract<SettingDef, { type: "text" }>, v: string): "links" | "pattern" | null => {
  if (hasLink(v)) return "links";
  if (def.pattern && !new RegExp(`^(?:${def.pattern})$`).test(v)) return "pattern";
  return null;
};

/** The wording of `settingsError`'s answers: a bot's `messages.settings.errors`, or these. */
export type SettingErrorMessages = Messages["settings"]["errors"];
export const DEFAULT_SETTING_ERRORS: SettingErrorMessages = Object.freeze({
  number: ({ label }) => `${label}: enter a number.`,
  boolean: ({ label }) => `${label}: on or off.`,
  choice: ({ label }) => `${label}: pick one of its options.`,
  color: ({ label }) => `${label}: pick a colour (like #ff3d8b).`,
  text: ({ label }) => `${label}: enter some text.`,
  empty: ({ label }) => `${label}: can't be empty.`,
  links: ({ label }) => `${label}: links aren't allowed.`,
  pattern: ({ label, help }) => `${label}: ${help ?? "that value isn't allowed"}.`,
});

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

/**
 * Why a submitted value can't be saved (for the control page), or null. A value of the wrong kind is refused, never
 * quietly replaced by the default: a number that isn't one, a switch that isn't on or off, a choice that isn't offered,
 * a colour that isn't "#rrggbb", text that is empty, has a link or misses its pattern. A number outside its range is
 * not refused: it is saved as the nearest allowed value. Settings that weren't submitted are left alone.
 */
export function settingsError(schema: SettingsSchema, values: Record<string, unknown>, m: SettingErrorMessages = DEFAULT_SETTING_ERRORS): string | null {
  for (const [key, def] of Object.entries(schema)) {
    const v = values[key];
    if (v === undefined) continue;
    const label = def.label;
    switch (def.type) {
      case "number": {
        const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
        if (!Number.isFinite(n)) return m.number({ label });
        break;
      }
      case "boolean":
        if (typeof v !== "boolean" && v !== "true" && v !== "false") return m.boolean({ label });
        break;
      case "select":
        if (!def.options.some((o) => o.value === v)) return m.choice({ label });
        break;
      case "color":
        if (!hexColor(v)) return m.color({ label });
        break;
      case "text": {
        if (typeof v !== "string") return m.text({ label });
        const line = oneLine(v, def.maxLength);
        if (!line) return m.empty({ label });
        const problem = textProblem(def, line);
        if (problem === "links") return m.links({ label });
        if (problem === "pattern") return m.pattern({ label, help: def.patternHelp });
        break;
      }
    }
  }
  return null;
}

/** Every key in the schema, from stored values where valid, else defaults. Unknown keys are dropped. */
export function resolveSettings<S extends SettingsSchema>(schema: S, stored: Record<string, unknown>): SettingsValues<S> {
  const out: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(schema)) out[key] = coerce(def, stored[key]);
  return out as SettingsValues<S>;
}
