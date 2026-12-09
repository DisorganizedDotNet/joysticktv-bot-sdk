// One copy of a bot, run as its own process by tips-two-processes.test.ts: it opens the shared database and keeps
// running the retry pass, counting each tip it handles in a table.
//   bun tip-worker.ts <database> <name> <sync|async> <milliseconds to run>
import { createBot } from "../../src";
import { minimalCommands } from "../../src/testing";

const [path, name, mode, ms] = [process.argv[2]!, process.argv[3]!, process.argv[4]!, Number(process.argv[5])];
const bot = createBot(
  {
    info: { name: "Worker", slug: "worker", command: "worker", emoji: "👷", operatorName: "Test", contactEmail: "" },
    scopes: [],
    ...minimalCommands,
    onTip:
      mode === "async"
        ? async (_ctx, tip) => {
            await Bun.sleep(2);
            bot.db.$client.run("INSERT INTO counted (id, by, amount) VALUES (?, ?, ?)", [tip.eventId!, name, tip.amount]);
          }
        : (_ctx, tip) => {
            bot.db.$client.run("INSERT INTO counted (id, by, amount) VALUES (?, ?, ?)", [tip.eventId!, name, tip.amount]);
          },
  },
  { config: { dbPath: path, publicUrl: "http://localhost", logRawTips: false }, logSink: () => {} },
);
const until = Date.now() + ms;
while (Date.now() < until) {
  try {
    bot.retryPending();
  } catch {
    // the other process holds the database: try again
  }
  await Bun.sleep(1);
}
await Bun.sleep(50); // let async handlers finish
bot.db.$client.close();
