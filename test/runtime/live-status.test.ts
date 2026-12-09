// onLiveStatus: Joystick's stream status reaches the bot only when it says something no event already said.
import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing/test-bot";

function makeWatcher(opts: BotOptions) {
  const heard: boolean[] = [];
  const bot = createBot(
    {
      info: { name: "Watcher", slug: "watcher", command: "watcher", emoji: "👀", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write", "stream:read"],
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
  t.bot.setLive(t.CHANNEL, null); // a restart: nothing is known
  t.joystickSays(true);
  expect(t.bot.heard).toEqual([true, true, true]);
});

test("not called for a channel without the bot installed", () => {
  const t = testBot(makeWatcher);
  t.joystickSays(true, { channel: "elsewhere" });
  expect(t.bot.heard).toEqual([]);
});

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const jwt = (channel_id: string) => `x.${Buffer.from(JSON.stringify({ channel_id })).toString("base64url")}.y`;

test("a check that fails makes the status unknown, but the next good answer isn't news unless it changed", async () => {
  let answer: () => Response = () => json({ live: true });
  const t = testBot((o) => makeWatcher({ ...o, fetch: async () => answer(), logSink: () => {} }));
  t.bot.rt.store.installs.save({ accessToken: jwt(t.CHANNEL), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  t.streamEvent("started", { who: "s" }); // the bot heard the stream start
  await t.bot.checkLive(t.CHANNEL);
  expect(t.bot.heard).toEqual([]);

  answer = () => new Response("gateway timeout", { status: 504 });
  await t.bot.checkLive(t.CHANNEL);
  expect(t.bot.rt.liveNow(t.CHANNEL)).toBeNull(); // unknown, not guessed
  answer = () => json({ live: true });
  await t.bot.checkLive(t.CHANNEL);
  expect(t.bot.rt.liveNow(t.CHANNEL)).toBe(true);
  expect(t.bot.heard).toEqual([]); // still live, as it was all along: nothing to catch up on

  answer = () => new Response("gateway timeout", { status: 504 });
  await t.bot.checkLive(t.CHANNEL);
  answer = () => json({ live: false }); // it ended while Joystick wasn't answering, and the end event was missed
  await t.bot.checkLive(t.CHANNEL);
  expect(t.bot.heard).toEqual([false]);
});

test("an answer asked for before a start or end event arrived doesn't overrule the event", async () => {
  let release!: (r: Response) => void;
  const t = testBot((o) => makeWatcher({ ...o, fetch: () => new Promise<Response>((r) => (release = r)), logSink: () => {} }));
  t.bot.rt.store.installs.save({ accessToken: jwt(t.CHANNEL), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  t.streamEvent("started", { who: "s" });
  const asking = t.bot.checkLive(t.CHANNEL); // asked while live...
  await Bun.sleep(5);
  t.streamEvent("ended", { who: "s" }); // ...the stream ends before Joystick answers
  release(json({ live: true })); // the answer is from before the end
  await asking;
  expect(t.bot.rt.liveNow(t.CHANNEL)).toBe(false);
  expect(t.bot.heard).toEqual([]);
});

test("a check that fails doesn't wipe a start or end event that arrived while it was being asked", async () => {
  let fail!: (r: Response) => void;
  const t = testBot((o) => makeWatcher({ ...o, fetch: () => new Promise<Response>((r) => (fail = r)), logSink: () => {} }));
  t.bot.rt.store.installs.save({ accessToken: jwt(t.CHANNEL), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  const asking = t.bot.checkLive(t.CHANNEL);
  await Bun.sleep(5);
  t.streamEvent("started", { who: "s" }); // known, and newer than the question
  fail(new Response("gateway timeout", { status: 504 }));
  await asking;
  expect(t.bot.rt.liveNow(t.CHANNEL)).toBe(true);
});
