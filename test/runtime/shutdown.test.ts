// A deploy or restart stops the process with SIGTERM. The bot lets queued chat go out, closes its connections and its
// database, and exits at once.
import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing/test-bot";

const makeBot = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Stop", slug: "stop", command: "stop", emoji: "🛑", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read"],
      ...minimalCommands,
    },
    opts,
  );

test("shutdown closes the database and exits once, without waiting when nothing is queued", async () => {
  const t = testBot(makeBot);
  const exits: number[] = [];
  const started = Date.now();
  await Promise.all([
    t.bot.shutdown("SIGTERM", { exit: (c) => exits.push(c) }),
    t.bot.shutdown("SIGTERM", { exit: (c) => exits.push(c) }),
  ]);
  expect(exits).toEqual([0]);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(() => t.bot.db.$client.query("select 1").get()).toThrow();
});

test("onShutdown runs after the bot has stopped and before the process exits, and a failure in it still exits", async () => {
  const order: string[] = [];
  const makeWith = (onShutdown: () => Promise<void>) => (opts: BotOptions) =>
    createBot({ info: { name: "Stop", slug: "stop2", command: "stop", emoji: "🛑", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands, onShutdown }, { ...opts, logSink: () => {} });

  const t = testBot(
    makeWith(async () => {
      order.push(`hook (db closed: ${(() => { try { t.bot.db.$client.query("select 1").get(); return false; } catch { return true; } })()})`);
      await Bun.sleep(5);
      order.push("hook done");
    }),
  );
  await t.bot.shutdown("SIGTERM", { exit: () => void order.push("exit") });
  expect(order).toEqual(["hook (db closed: true)", "hook done", "exit"]);

  const exits: number[] = [];
  const failing = testBot(makeWith(async () => { throw new Error("exporter down"); }));
  await failing.bot.shutdown("SIGTERM", { exit: (code) => void exits.push(code) });
  expect(exits).toEqual([0]);
});
