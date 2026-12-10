// A bot's control actions must not change what its settings are typed as (they once widened them to any schema).
import { expect, test } from "bun:test";
import { action, createBot, defineCommands, number, type BotOptions } from "../../src";
import { testBot } from "../../src/testing/test-bot";

const make = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Typed", slug: "typed", emoji: "🔢", operatorName: "", contactEmail: "" },
      scopes: [],
      settings: { limit: { type: "number", label: "Limit", default: 3, min: 1, max: 9 } },
      commands: defineCommands({ max: { trigger: "!max", what: "The limit", reply: "chat" } }),
      handlers: {
        // `limit` is a number here: arithmetic on it only compiles if the settings kept their type.
        max: (ctx) => ctx.reply(`max ${ctx.settings.limit + 1}`),
      },
      control: {
        web: true,
        actions: { bump: action({ what: "Adds to a number", args: [number("by")], run: (_ctx, { by }) => ({ ok: true, message: `${by + 1}` }) }) },
      },
    },
    opts,
  );

test("settings keep their types next to control actions", async () => {
  const t = testBot(make);
  t.install();
  t.chat("bob", "!max");
  expect(t.take()).toEqual(["max 4"]);
  const limit: number = t.bot.rt.settingsFor(t.CHANNEL).limit;
  expect(limit).toBe(3);
  expect(await t.control().run("bump", { by: 1 })).toMatchObject({ ok: true, message: "2" });
});
