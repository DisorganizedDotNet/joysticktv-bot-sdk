// onLiveStatus: Joystick's stream status reaches the bot only when it says something no event already said.
import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../src";
import { minimalCommands, testBot } from "../src/testing/test-bot";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;
function makeWatcher(opts: BotOptions) {
  const heard: boolean[] = [];
  const bot = createBot(
    {
      info: { name: "Watcher", slug: "watcher", command: "watcher", emoji: "👀", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write", "stream:read"],
      migrationsFolder: MIGRATIONS,
      ...minimalCommands,
      onLiveStatus: (_ctx, live) => void heard.push(live),
    },
    opts,
  );
  return Object.assign(bot, { heard });
}

test("called on the first answer after a restart and on changes no event announced; never twice for the same", () => {
  const t = testBot(makeWatcher);
  t.install();
  t.joystickSays(true); // first answer (a restart): unknown to live
  t.joystickSays(true); // same answer every minute after
  expect(t.bot.heard).toEqual([true]);
  t.streamEvent("stream_ending"); // the event already said offline
  t.joystickSays(false);
  expect(t.bot.heard).toEqual([true]);
  t.joystickSays(true); // a start no event announced
  expect(t.bot.heard).toEqual([true, true]);
  t.bot.setLive(t.CHANNEL, null); // a failed check (or a restart)
  t.joystickSays(true);
  expect(t.bot.heard).toEqual([true, true, true]);
});

test("not called for a channel without the bot installed", () => {
  const t = testBot(makeWatcher);
  t.joystickSays(true, { channel: "elsewhere" });
  expect(t.bot.heard).toEqual([]);
});
