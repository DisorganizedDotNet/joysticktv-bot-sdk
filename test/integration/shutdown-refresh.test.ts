// The real shutdown path: a token refresh that Joystick answers while the bot is stopping must reach the database
// before it closes. Joystick has already retired the old refresh token by then, so losing the new one loses the install.
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot } from "../../src";
import { minimalCommands } from "../../src/testing";

const path = join(tmpdir(), `sdk-shutdown-${crypto.randomUUID()}.sqlite`);
afterAll(() => {
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});
const jwt = (n: number) => `x.${Buffer.from(JSON.stringify({ channel_id: "ch", n })).toString("base64url")}.y`;

test("a refresh answered during shutdown, even seconds into it, is stored before the database closes", async () => {
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  const lines: any[] = [];
  const free = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = free.port;
  free.stop(true);
  const bot = createBot(
    { info: { name: "Stop", slug: "stopping", command: "stop", emoji: "🛑", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands },
    {
      config: { port, dbPath: path, publicUrl: "http://localhost", clientId: "i", clientSecret: "s" },
      logSink: (level, line) => void lines.push({ level, ...JSON.parse(line) }),
      fetch: async (url: string) => {
        if (String(url).includes("/oauth/token")) {
          await answered;
          return Response.json({ access_token: jwt(2), refresh_token: "refresh-2", expires_in: 864000 });
        }
        return Response.json({ live: false });
      },
    },
  );
  bot.rt.store.installs.save({ accessToken: jwt(1), refreshToken: "refresh-1", expiresAt: Date.now() + 1000 });
  bot.start();
  await Bun.sleep(30); // the token is due: the refresh is waiting on Joystick

  const exits: number[] = [];
  const stopping = bot.shutdown("SIGTERM", { exit: (code) => void exits.push(code) });
  const again = bot.shutdown("SIGINT", { exit: (code) => void exits.push(code) }); // a second signal: the same shutdown
  // Joystick takes its time: longer than the whole of the usual drain.
  await Bun.sleep(3500);
  let finished = false;
  void again.then(() => (finished = true));
  await Bun.sleep(10);
  expect(finished).toBe(false); // the second caller is waiting too, not told "done" early
  release();
  await Promise.all([stopping, again]);

  expect(exits).toEqual([0]);
  const db = new Database(path, { readonly: true });
  const row = db.query("select refresh_token from installs").get() as { refresh_token: string };
  db.close();
  expect(row.refresh_token).toBe("refresh-2");
  expect(lines.filter((l) => l.level === "error").map((l) => l.event)).toEqual([]);
}, 15_000);
