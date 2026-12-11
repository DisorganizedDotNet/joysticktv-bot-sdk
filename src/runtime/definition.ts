// A bot's definition, checked when the bot is created (a mistake fails at startup, not when a viewer types a command),
// and the settings it ends up with: the SDK's own, a cooldown per command, then the bot's.
import type { Commands } from "./commands";
import type { Messages } from "./messages";
import { builtInSettings, hexColor, type SettingsSchema } from "./settings";
import type { Tuning } from "./tuning";
import type { BotDefinition } from "./types";

/** Every command needs a handler and every handler a command; a colour setting's default must be "#rrggbb". */
export function checkDefinition(def: BotDefinition<any, any>) {
  const ids = Object.keys(def.commands.commands);
  for (const id of ids) if (typeof (def.handlers as any)[id] !== "function") throw new Error(`${def.info.slug}: no handler for command "${id}"`);
  for (const id of Object.keys(def.handlers)) if (!ids.includes(id)) throw new Error(`${def.info.slug}: handler for undeclared command "${id}"`);
  if (!!def.overlayUrl !== !!def.overlaySize) throw new Error(`${def.info.slug}: overlayUrl needs overlaySize (and only then)`);
  for (const [key, d] of Object.entries((def.settings ?? {}) as SettingsSchema))
    if (d.type === "color" && (typeof d.default !== "string" || hexColor(d.default) !== d.default)) throw new Error(`${def.info.slug}: setting "${key}" needs a default like "#ff3d8b"`);
}

/** A cooldown setting for each command anyone (or any subscriber) can use, so the streamer can tune it. */
function cooldownSettings(def: BotDefinition<any, any>, m: Messages, t: Tuning): SettingsSchema {
  const out: SettingsSchema = {};
  for (const [id, c] of Object.entries(def.commands.commands as Commands)) {
    if (c.who === "mods" || c.who === "streamer") continue;
    out[`cooldown:${id}`] = { type: "number", label: m.settings.cooldownLabel({ trigger: c.trigger.trim() }), help: c.what, default: c.cooldown ?? 0, min: 0, max: t.cooldownMaxSeconds };
  }
  return out;
}

/** Every setting a channel has, and the group each of the SDK's own is shown under on the control page. */
export function settingsSchema(def: BotDefinition<any, any>, m: Messages, t: Tuning, webControl: boolean) {
  const sdk = builtInSettings(m.settings, t, webControl);
  const cooldowns = cooldownSettings(def, m, t);
  const groups: Record<string, string> = {};
  for (const k of Object.keys(sdk)) groups[k] = k === "modsGetControlLink" ? m.settings.groupControlLink : m.settings.groupProtection;
  for (const k of Object.keys(cooldowns)) groups[k] = m.settings.groupCooldowns;
  const schema: SettingsSchema = { ...sdk, ...cooldowns, ...((def.settings ?? {}) as SettingsSchema) };
  return { schema, groups };
}
