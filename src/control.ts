import { Elysia, NotFoundError, t } from "elysia";
import { WHISPER_SCOPE } from "./pipeline";
import { usernameShaped } from "./safety/safe-text";
import { resolveSettings, settingsError, type SettingDef, type SettingsSchema } from "./settings";
import type { ChannelRow } from "./store";
import type { BotDefinition, Runtime } from "./types";

export type SettingField = SettingDef & { key: string; group: string };

/** A short, quotable form of a channel id (Joystick's ids are 64 hex characters). */
export const supportCode = (channelId: string) => channelId.slice(0, 8).toLowerCase();

/** Control pages put this in the URL where the secret would go, and send the real secret in CONTROL_HEADER. */
export const CONTROL_PATH = "~";
export const CONTROL_HEADER = "x-control-secret";

/** The control-page API. Every route is scoped by the channel's secret link. */
export function controlRoutes<S extends SettingsSchema>(
  def: BotDefinition<S, any>,
  rt: Runtime<S>,
  fullSchema: SettingsSchema,
  groups: Record<string, string>,
) {
  const find = (secret: string): ChannelRow => {
    const row = rt.store.channels.bySecret(secret);
    if (!row) throw new NotFoundError("Unknown control link");
    return row;
  };

  const view = (row: ChannelRow) => ({
    // The start of the channel's id, which every log line carries: a streamer quotes it in a bug report and the
    // operator finds the channel with scripts/whois.sh or a log search.
    supportCode: supportCode(row.channelId),
    bot: { name: def.info.name, emoji: def.info.emoji, slug: def.info.slug, command: def.info.command },
    channelId: row.channelId,
    paused: row.paused,
    canWhisper: !!row.scope?.split(/\s+/).includes(WHISPER_SCOPE),
    blocked: rt.store.blocks.list(row.channelId),
    fields: Object.entries(fullSchema).map(([key, d]) => ({ ...d, key, group: groups[key] ?? def.info.name })) as SettingField[],
    values: resolveSettings(fullSchema, row.values) as Record<string, number | boolean | string>,
    links: def.links?.(row.channelId) ?? [],
  });

  return new Elysia({ prefix: "/api/control/:secret" })
    .get("/", ({ params }) => view(find(params.secret)))
    .put(
      "/paused",
      ({ params, body }) => {
        const row = find(params.secret);
        rt.store.channels.setPaused(row.channelId, body.paused);
        return view(find(params.secret));
      },
      { body: t.Object({ paused: t.Boolean() }) },
    )
    .post(
      "/blocked",
      ({ params, body, status }) => {
        const row = find(params.secret);
        // Shape only: any username-shaped name can be blocked.
        const name = usernameShaped(body.username);
        if (!name) return status(400, { error: "That doesn't look like a Joystick username." });
        rt.store.blocks.add(row.channelId, name);
        return view(row);
      },
      { body: t.Object({ username: t.String({ maxLength: 40 }) }) },
    )
    .delete("/blocked/:username", ({ params }) => {
      const row = find(params.secret);
      rt.store.blocks.remove(row.channelId, params.username);
      return view(row);
    })
    .put(
      "/settings",
      ({ params, body, status }) => {
        const row = find(params.secret);
        const error = settingsError(fullSchema, body.values);
        if (error) return status(400, { error });
        rt.store.channels.setValues(row.channelId, resolveSettings(fullSchema, { ...row.values, ...body.values }));
        return view(find(params.secret));
      },
      { body: t.Object({ values: t.Record(t.String(), t.Union([t.String(), t.Number(), t.Boolean()])) }) },
    )
    .post("/reset", ({ params }) => {
      const row = find(params.secret);
      return { secret: rt.store.channels.resetSecret(row.channelId) };
    });
}

/** Type for Eden clients (the control page). */
export type ControlApi = ReturnType<typeof controlRoutes>;
