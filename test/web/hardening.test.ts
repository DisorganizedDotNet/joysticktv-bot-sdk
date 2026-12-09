// The web server and the error paths under hostile or unlucky input.
import { expect, test } from "bun:test";
import { statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, defineCommands, JoystickApiError, type BotOptions } from "../../src";
import { MAX_KEYS, WindowLimiter } from "../../src/runtime/safety/limits";
import { errorFields } from "../../src/telemetry/log";
import { minimalCommands, testBot } from "../../src/testing";
import { limitKey } from "../../src/web/server";

const info = (slug: string) => ({ name: "Hard", slug, command: "hard", emoji: "🧱", operatorName: "Test", contactEmail: "" });
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const jwt = (channel_id: string) => `x.${Buffer.from(JSON.stringify({ channel_id })).toString("base64url")}.y`;
const freePort = () => {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port;
  s.stop(true);
  return port;
};

test("a request body over the limit is refused before the bot reads it", async () => {
  const port = freePort();
  const bot = createBot({ info: info("body"), scopes: [], ...minimalCommands }, { config: { port, dbPath: ":memory:", publicUrl: "http://localhost" }, logSink: () => {} });
  bot.start();
  try {
    const big = JSON.stringify({ values: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, i])) }); // about 250 KB
    const res = await fetch(`http://127.0.0.1:${port}/api/control/not-a-secret/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: big }).catch((e) => e as Error);
    // Bun answers 413, or closes the connection once it has seen enough: either way the body was not accepted.
    expect(res instanceof Response ? res.status : 413).toBe(413);
    const small = await fetch(`http://127.0.0.1:${port}/api/control/not-a-secret/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: { a: 1 } }) });
    expect(small.status).toBe(404); // read, and answered: no such control link
  } finally {
    bot.stop();
  }
});

test("the test routes can't be turned on with a public address", () => {
  const make = (publicUrl: string) => () => createBot({ info: info("routes"), scopes: [], ...minimalCommands }, { config: { dbPath: ":memory:", enableTestRoutes: true, publicUrl }, logSink: () => {} });
  expect(make("https://bot.example.com")).toThrow(/ENABLE_TEST_ROUTES/);
  expect(make("https://203.0.113.9")).toThrow(/ENABLE_TEST_ROUTES/);
  for (const local of ["http://localhost:3000", "http://127.0.0.1:3000", "https://bot.test", "http://ping.localhost"]) expect(make(local)).not.toThrow();
});

test("the control API and the install redirect are never cacheable", async () => {
  const t = testBot((o: BotOptions) => createBot({ info: info("cache"), scopes: [], ...minimalCommands }, { ...o, fetch: async () => json({ access_token: jwt("ch1"), refresh_token: "r", expires_in: 864000 }), logSink: () => {} }));
  t.install();
  const control = await t.bot.app.handle(new Request("http://localhost/api/control/~/", { headers: { "x-control-secret": t.secret() } }));
  expect(control.status).toBe(200);
  expect(control.headers.get("cache-control")).toBe("no-store");
  const callback = await t.bot.app.handle(new Request("http://localhost/callback?code=abc"));
  expect(callback.headers.get("location")).toContain("/installed#");
  expect(callback.headers.get("cache-control")).toBe("no-store");
  t.bot.stop();
});

test("IPv6 visitors are counted by their /64, so changing address inside it buys no fresh limit", () => {
  expect(limitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(limitKey("2001:db8:1:2::1"));
  expect(limitKey("2001:0db8:0001:0002:0:0:0:9")).toBe("2001:db8:1:2::/64");
  expect(limitKey("2001:db8:1:3::1")).not.toBe(limitKey("2001:db8:1:2::1"));
  expect(limitKey("::1")).toBe("0:0:0:0::/64");
  expect(limitKey("::ffff:198.51.100.7")).toBe("198.51.100.7");
  expect(limitKey("198.51.100.7")).toBe("198.51.100.7");
  expect(limitKey("?")).toBe("?");
});

test("a flood of new addresses costs a bounded amount of work and memory", () => {
  let now = 1_000_000;
  const limiter = new WindowLimiter(60_000, { now: () => now });
  const started = performance.now();
  let allowed = 0;
  for (let i = 0; i < MAX_KEYS + 20_000; i++) if (limiter.allow(`addr-${i}`, 5)) allowed++;
  expect(performance.now() - started).toBeLessThan(2000); // it used to rescan the whole table for every new address
  expect(limiter.size).toBeLessThanOrEqual(MAX_KEYS);
  expect(allowed).toBe(MAX_KEYS); // past that, addresses it hasn't seen wait
  expect(limiter.allow("addr-1", 5)).toBe(true); // ones it has seen keep their own budget
  now += 61_000;
  expect(limiter.allow("someone-new", 5)).toBe(true); // and the next window makes room
});

test("the database file can be read by the bot's own user only", () => {
  const path = join(tmpdir(), `sdk-mode-${crypto.randomUUID()}.sqlite`);
  const bot = createBot({ info: info("mode"), scopes: [], ...minimalCommands }, { config: { dbPath: path, publicUrl: "http://localhost" }, logSink: () => {} });
  bot.rt.store.channels.get("ch1"); // a write, so the write-ahead log exists
  for (const f of [path, `${path}-wal`]) expect(statSync(f).mode & 0o077, f).toBe(0);
  bot.db.$client.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("a Joystick API error says which endpoint family and status, never the path or Joystick's words", async () => {
  const e = new JoystickApiError(422, JSON.stringify({ errors: { user: ["Zelda_The_Viewer is not banned"] } }), "DELETE", "/chat/users/Zelda_The_Viewer/ban");
  expect(e.message).toBe("Joystick API DELETE /chat failed: 422 (user)");
  expect(JSON.stringify(errorFields(e))).not.toContain("Zelda");
  expect(e.path).toBe("/chat/users/Zelda_The_Viewer/ban"); // still there for code that needs it
  expect(e.body).toContain("is not banned");
  expect(new JoystickApiError(0, "The operation timed out", "GET", "/me/stream").message).toBe("Joystick API GET /me failed: The operation timed out");

  // End to end: an API error thrown out of a bot's handler reaches the log without the viewer's name.
  const lines: string[] = [];
  const t = testBot((o: BotOptions) =>
    createBot(
      {
        info: info("leak"),
        scopes: [],
        ...minimalCommands,
        onChat: async (ctx, chat) => {
          await t.bot.rt.joystick(ctx.channelId).moderation.unban(chat.username);
        },
      },
      { ...o, fetch: async () => json({ errors: { user: ["Zelda_The_Viewer is not banned"] } }, 422), logSink: (_l, line) => void lines.push(line) },
    ),
  );
  t.bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  t.chat("Zelda_The_Viewer", "hello");
  await t.flush();
  expect(lines.some((l) => l.includes("handler.failed"))).toBe(true);
  expect(lines.join("\n")).not.toContain("Zelda_The_Viewer");
});

test("a whisper Joystick accepts but doesn't send is not 'sent': the reply falls back to chat, the control link to its hint", async () => {
  const t = testBot((o: BotOptions) =>
    createBot(
      { info: info("whisper"), scopes: [], commands: defineCommands({ status: { what: "Private answer" } }, { overlay: false }), handlers: { status: (ctx) => ctx.reply("your private answer") } },
      { ...o, fetch: async () => json({ sent: false, username: "kat" }), logSink: () => {} },
    ),
  );
  t.bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  t.bot.rt.store.channels.setScope("ch1", "chat:read chat:write chat:whisper:write");
  expect(await t.bot.rt.whisper("ch1", "kat", "hello")).toBe(false);

  t.chat("kat", "!hard");
  await t.flush();
  expect(t.take()).toEqual(["your private answer"]); // in chat, since the whisper didn't go out

  t.chat("Host", "!hard control", { badges: ["streamer"], streamer: "Host" });
  await t.flush();
  expect(t.take().join(" ")).toContain("control page"); // told where the link is, without the link
});

test("an error hook that fails, by throwing or by a rejected promise, is reported and never ends the process", () => {
  const script = `
    import { createBot, defineCommands } from "${new URL("../../src/index.ts", import.meta.url).pathname}";
    import { testBot } from "${new URL("../../src/testing/index.ts", import.meta.url).pathname}";
    const lines = [];
    const t = testBot((o) => createBot({
      info: { name: "H", slug: "hook", command: "h", emoji: "x", operatorName: "", contactEmail: "" }, scopes: [],
      commands: defineCommands({ status: { what: "s" } }, { overlay: false }),
      handlers: { status: () => { throw new Error("handler bug"); } },
      onError: async () => { throw new Error("the error tracker is down"); },
    }, { ...o, logSink: (_l, line) => lines.push(JSON.parse(line)) }));
    t.chat("v", "!h"); t.advance(120); t.bot.resetCooldowns(); t.chat("v", "!h");
    await Bun.sleep(50);
    console.log(JSON.stringify({ alive: true, reported: lines.filter((l) => l.event === "error_hook.failed").length }));
  `;
  const run = Bun.spawnSync(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!)).toEqual({ alive: true, reported: 1 }); // said once, not per error
});
