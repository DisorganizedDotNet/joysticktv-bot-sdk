import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing/test-bot";

const make = (opts: BotOptions) =>
  createBot({ info: { name: "T", slug: "t", emoji: "🤖", operatorName: "T", contactEmail: "" }, scopes: ["chat:read"], ...minimalCommands }, opts);

test("installedChannels lists each installed channel once, and drops one that's removed", async () => {
  const t = testBot(make);
  expect(t.bot.rt.installedChannels()).toEqual([]);
  t.install("ch1");
  t.install("ch2");
  expect(t.bot.rt.installedChannels().sort()).toEqual(["ch1", "ch2"]);
  await t.bot.rt.uninstall("ch1");
  expect(t.bot.rt.installedChannels()).toEqual(["ch2"]);
});

test("grantedScopes: the scopes Joystick reported for the install; null when it didn't say", () => {
  const t = testBot(make);
  expect(t.bot.rt.grantedScopes("ch1")).toBeNull();
  t.install("ch1");
  t.bot.rt.store.channels.setScope("ch1", "chat:read  chat:write tipmenu:write");
  expect(t.bot.rt.grantedScopes("ch1")).toEqual(["chat:read", "chat:write", "tipmenu:write"]);
});
