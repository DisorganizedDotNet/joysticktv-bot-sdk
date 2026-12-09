// A deploy or restart stops the process with SIGTERM. The bot lets queued chat go out, closes its connections and its
// database, and exits at once.
import { expect, test } from "bun:test";
import { createBot, type BotOptions } from "../src";
import { minimalCommands, testBot } from "../src/testing/test-bot";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;
const makeBot = (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Stop", slug: "stop", command: "stop", emoji: "🛑", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read"],
      migrationsFolder: MIGRATIONS,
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
