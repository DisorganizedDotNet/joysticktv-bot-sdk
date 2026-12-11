// The web server and the error paths under hostile or unlucky input.
import { expect, test } from "bun:test";
import { statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, defineCommands, wordCommands, JoystickApiError, type BotOptions } from "../../src";
import { MAX_KEYS, WindowLimiter } from "../../src/runtime/safety/limits";
import { errorFields } from "../../src/telemetry/log";
import { minimalCommands, testBot } from "../../src/testing";
import { limitKey } from "../../src/web/server";

const info = (slug: string) => ({ name: "Hard", slug, emoji: "🧱", operatorName: "Test", contactEmail: "" });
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
  const bot = createBot({ info: info("body"), scopes: [], ...minimalCommands, control: { web: true } }, { config: { port, dbPath: ":memory:", publicUrl: "http://localhost" }, logSink: () => {} });
  bot.start();
  try {
    const big = JSON.stringify({ values: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, i])) }); // about 250 KB
    const url = `http://127.0.0.1:${port}/api/control/actions/settings.set`;
    const headers = { "content-type": "application/json", "x-control-secret": "not-a-secret" };
    const res = await fetch(url, { method: "POST", headers, body: big }).catch((e) => e as Error);
    // Bun answers 413, or closes the connection once it has seen enough: either way the body was not accepted.
    expect(res instanceof Response ? res.status : 413).toBe(413);
    const small = await fetch(url, { method: "POST", headers, body: JSON.stringify({ args: { values: { a: 1 } } }) });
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
  const t = testBot((o: BotOptions) => createBot({ info: info("cache"), scopes: [], ...minimalCommands, control: { web: true } }, { ...o, fetch: async () => json({ access_token: jwt("ch1"), refresh_token: "r", expires_in: 864000 }), logSink: () => {} }));
  t.install();
  const control = await t.bot.app.handle(new Request("http://localhost/api/control", { headers: { "x-control-secret": t.secret() } }));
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
      { info: info("whisper"), scopes: [], commands: wordCommands("hard", { "": { what: "Private answer", reply: "whisper" }, control: { what: "Control link", who: "streamer", reply: "whisper" } }, { bareId: "status" }), handlers: { status: (ctx) => ctx.reply("your private answer"), control: (ctx) => ctx.sendControlLink() }, control: { web: true } },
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
    import { createBot, defineCommands, wordCommands } from "${new URL("../../src/index.ts", import.meta.url).pathname}";
    import { testBot } from "${new URL("../../src/testing/index.ts", import.meta.url).pathname}";
    const lines = [];
    const t = testBot((o) => createBot({
      info: { name: "H", slug: "hook", emoji: "x", operatorName: "", contactEmail: "" }, scopes: [],
      commands: wordCommands("h", { "": { what: "s", reply: "whisper" } }, { bareId: "status" }),
      handlers: { status: () => { throw new Error("handler bug"); } },
      onError: async () => { throw new Error("the error tracker is down"); },
    }, { ...o, logSink: (_l, line) => lines.push(JSON.parse(line)) }));
    t.chat("v", "!h"); t.advance(120); t.bot.resetCooldowns(); t.chat("v", "!h");
    await Bun.sleep(50);
    console.log(JSON.stringify({ alive: true, reported: lines.filter((l) => l.event === "handler.failed" && l.where === "onError").length }));
  `;
  const run = Bun.spawnSync(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!)).toEqual({ alive: true, reported: 1 }); // said once, not per error
});

// ---------- found by review of the first fixes ----------

test("with the test routes on, the server answers this machine only", async () => {
  const { networkInterfaces } = await import("node:os");
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  const port = freePort();
  const bot = createBot({ info: info("loopback"), scopes: [], ...minimalCommands }, { config: { port, dbPath: ":memory:", publicUrl: "http://localhost:3000", enableTestRoutes: true }, logSink: () => {} });
  bot.start();
  try {
    const local = await fetch(`http://127.0.0.1:${port}/api/test/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "v", text: "hi" }) });
    expect(local.status).toBe(200);
    if (lan) {
      const outside = await fetch(`http://${lan}:${port}/api/test/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "v", text: "hi" }), signal: AbortSignal.timeout(1500) }).then(
        (r) => `answered ${r.status}`,
        () => "refused",
      );
      expect(outside).toBe("refused");
    }
  } finally {
    bot.stop();
  }
});

test("a database that already exists keeps the permissions it was given", async () => {
  const { chmodSync } = await import("node:fs");
  const path = join(tmpdir(), `sdk-mode-existing-${crypto.randomUUID()}.sqlite`);
  const first = createBot({ info: info("mode2"), scopes: [], ...minimalCommands }, { config: { dbPath: path, publicUrl: "http://localhost" }, logSink: () => {} });
  first.db.$client.close();
  chmodSync(path, 0o640); // the operator lets a backup group read it
  const again = createBot({ info: info("mode2"), scopes: [], ...minimalCommands }, { config: { dbPath: path, publicUrl: "http://localhost" }, logSink: () => {} });
  expect(statSync(path).mode & 0o777).toBe(0o640);
  again.db.$client.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("addresses are read however a proxy or socket writes them, and a bad one can't break a request", async () => {
  const { coarseKey } = await import("../../src/web/server");
  expect(limitKey("1.2.3.4:5678")).toBe("1.2.3.4");
  expect(limitKey("[2001:db8:1:2::9]:443")).toBe("2001:db8:1:2::/64");
  expect(limitKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  expect(limitKey("::ffff:102:304")).toBe("1.2.3.4"); // an IPv4 address in its other IPv6 spellings
  expect(limitKey("0:0:0:0:0:ffff:1.2.3.4")).toBe("1.2.3.4");
  expect(limitKey("64:ff9b::102:304")).toBe("64:ff9b:0:0::/64"); // a different network, not IPv4-mapped
  for (const bad of [undefined, null, "", 42, {}, "not an address", ":::", "1::2::3"]) expect(typeof limitKey(bad)).toBe("string");
  expect(limitKey(undefined)).toBe("?");
  expect(coarseKey("203.0.113.77")).toBe("203.0.113.0/24");
  expect(coarseKey("::ffff:203.0.113.77")).toBe("203.0.113.0/24");
  expect(coarseKey("2001:db8:1:2::9")).toBe("2001:db8:1::/48");

  const t = testBot((o: BotOptions) => createBot({ info: info("badip"), scopes: [], ...minimalCommands, clientIp: (() => undefined) as any }, { ...o, logSink: () => {} }));
  expect((await t.bot.app.handle(new Request("http://localhost/health"))).status).toBe(200);
  expect((await t.bot.app.handle(new Request("http://localhost/api/control/nope"))).status).toBe(404);
  const thrower = testBot((o: BotOptions) => createBot({ info: info("throwip"), scopes: [], ...minimalCommands, clientIp: () => { throw new Error("bad header"); } }, { ...o, logSink: () => {} }));
  expect((await thrower.bot.app.handle(new Request("http://localhost/api/control/nope"))).status).toBe(404);
});

test("when the limiter's table is full, newcomers are counted by their network: a flood from one network can't shut out the rest", () => {
  const limiter = new WindowLimiter(60_000, { now: () => 1_000_000 });
  for (let i = 0; i < MAX_KEYS; i++) limiter.allow(`flood-${i}`, 5); // the table fills with a flood of addresses
  let floodAllowed = 0;
  for (let i = 0; i < 1000; i++) if (limiter.allow(`flood-new-${i}`, 5, "flood-network")) floodAllowed++;
  expect(floodAllowed).toBe(5); // more of the flood shares one network's budget
  let othersAllowed = 0;
  for (let i = 0; i < 50; i++) if (limiter.allow(`visitor-${i}`, 5, `network-${i}`)) othersAllowed++;
  expect(othersAllowed).toBe(50); // visitors from other networks still get in
  expect(limiter.allow("no-network-given", 5)).toBe(false);
});

test("an error hook that returns a rejecting promise-like, not a native Promise, is still contained", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const lines: any[] = [];
  const t = testBot((o: BotOptions) =>
    createBot(
      {
        info: info("thenable"),
        scopes: [],
        commands: wordCommands("hard", { "": { what: "s", reply: "whisper" } }, { bareId: "status" }),
        handlers: { status: () => { throw new Error("handler bug"); } },
        onError: (() => ({ then: (_ok: unknown, fail: (e: Error) => void) => setTimeout(() => fail(new Error("tracker down")), 1) })) as any,
      },
      { ...o, logSink: (_l, line) => void lines.push(JSON.parse(line)) },
    ),
  );
  t.chat("v", "!hard");
  await Bun.sleep(30);
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
  expect(lines.filter((l) => l.event === "handler.failed" && l.where === "onError")).toHaveLength(1);
});

// ---------- found by the second review ----------

test("with the test routes on, the listening address can only be this machine", () => {
  const make = (host: string | undefined) => () => createBot({ info: info("host"), scopes: [], ...minimalCommands }, { config: { dbPath: ":memory:", enableTestRoutes: true, publicUrl: "http://localhost:3000", host }, logSink: () => {} });
  expect(make("0.0.0.0")).toThrow(/HOST/);
  expect(make("192.168.1.20")).toThrow(/HOST/);
  for (const ok of [undefined, "127.0.0.1", "::1", "localhost"]) expect(make(ok)).not.toThrow();
});

test("an existing database that other users can read is pointed out at start", async () => {
  const { chmodSync } = await import("node:fs");
  const path = join(tmpdir(), `sdk-mode-warn-${crypto.randomUUID()}.sqlite`);
  const lines: any[] = [];
  const open = () => createBot({ info: info("warn"), scopes: [], ...minimalCommands }, { config: { dbPath: path, publicUrl: "http://localhost" }, logSink: (_l, line) => void lines.push(JSON.parse(line)) });
  open().db.$client.close();
  expect(lines.filter((l) => l.event === "db.permissions_misconfigured")).toEqual([]); // created private
  chmodSync(path, 0o644);
  open().db.$client.close();
  expect(lines.filter((l) => l.event === "db.permissions_misconfigured")[0]).toMatchObject({ level: "warn", mode: "644" });
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("address keys are bounded and only text counts as an address", () => {
  expect(limitKey("001.002.003.004")).toBe("1.2.3.4");
  expect(limitKey("x".repeat(5000)).length).toBeLessThanOrEqual(64);
  expect(limitKey(Promise.resolve("1.2.3.4"))).toBe("?");
  expect(limitKey(Object.create(null))).toBe("?");
});

test("when even the networks' table is full, the remaining newcomers share one budget: some still get in", () => {
  const limiter = new WindowLimiter(60_000, { now: () => 1_000_000 });
  for (let i = 0; i < MAX_KEYS; i++) limiter.allow(`a-${i}`, 5);
  for (let i = 0; i < MAX_KEYS / 10; i++) limiter.allow(`b-${i}`, 5, `net-${i}`);
  const started = performance.now();
  let allowed = 0;
  for (let i = 0; i < 5000; i++) if (limiter.allow(`c-${i}`, 5, `other-net-${i}`)) allowed++;
  expect(allowed).toBe(5 * 20);
  expect(performance.now() - started).toBeLessThan(1000); // no rescan of the table per refused newcomer
  expect(limiter.allow("a-1", 5)).toBe(true); // known visitors are unaffected
});

test("a REST call made before the bot starts doesn't leave its gateway holding the token that call's refresh retires", async () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    static OPEN = 1;
    readyState = 1;
    onmessage: any;
    onclose: any;
    onerror: any;
    constructor(readonly url: string) {
      FakeSocket.all.push(this);
    }
    send() {}
    close() {}
  }
  const RealSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as any;
  const presented: string[] = [];
  const lines: any[] = [];
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  const port = freePort();
  const bot = createBot(
    { info: info("early"), scopes: [], ...minimalCommands },
    {
      config: { port, dbPath: ":memory:", publicUrl: "http://localhost", clientId: "i", clientSecret: "s" },
      logSink: (_l, line) => void lines.push(JSON.parse(line)),
      fetch: async (url: string, init?: RequestInit) => {
        if (String(url).includes("/oauth/token")) {
          presented.push(new URLSearchParams(String(init?.body)).get("refresh_token")!);
          await answered;
          return json({ access_token: jwt("ch1") + "2", refresh_token: "refresh-2", expires_in: 864000 });
        }
        return json({ live: false });
      },
    },
  );
  try {
    bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "refresh-1", expiresAt: Date.now() + 1000 });
    const early = bot.rt.joystickApi("ch1", "GET", "/me/stream"); // the token is due: a refresh starts, with no gateway yet
    await Bun.sleep(5);
    bot.start();
    await Bun.sleep(5);
    release();
    await early;
    await Bun.sleep(20);
    expect(presented).toEqual(["refresh-1"]); // presented once, not again by the gateway
    expect(bot.rt.store.installs.byChannel("ch1")!.refreshToken).toBe("refresh-2");
    expect(FakeSocket.all.at(-1)!.url).toContain(encodeURIComponent(jwt("ch1") + "2")); // connected with the new token
    expect(lines.filter((l) => l.event === "gateway.token_save_refused")).toEqual([]);
  } finally {
    bot.stop();
    globalThis.WebSocket = RealSocket;
  }
});

// ---------- found by the third review ----------

test("a connection that was waiting on a token refresh to start doesn't start after the bot was stopped", async () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    static OPEN = 1;
    readyState = 1;
    onmessage: any;
    onclose: any;
    onerror: any;
    constructor(readonly url: string) {
      FakeSocket.all.push(this);
    }
    send() {}
    close() {}
  }
  const RealSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as any;
  const lines: any[] = [];
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  const bot = createBot(
    { info: info("stopped-early"), scopes: [], ...minimalCommands },
    {
      config: { port: freePort(), dbPath: ":memory:", publicUrl: "http://localhost", clientId: "i", clientSecret: "s" },
      logSink: (_l, line) => void lines.push(JSON.parse(line)),
      fetch: async (url: string) => {
        if (String(url).includes("/oauth/token")) {
          await answered;
          return json({ access_token: jwt("ch1") + "2", refresh_token: "refresh-2", expires_in: 864000 });
        }
        return json({ live: false });
      },
    },
  );
  try {
    bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "refresh-1", expiresAt: Date.now() + 1000 });
    const early = bot.rt.joystickApi("ch1", "GET", "/me/stream").catch(() => {});
    await Bun.sleep(5);
    bot.start();
    await Bun.sleep(5);
    bot.stop();
    release();
    await early;
    await Bun.sleep(20);
    expect(FakeSocket.all).toHaveLength(0);
    expect(bot.rt.store.installs.byChannel("ch1")!.refreshToken).toBe("refresh-2"); // the answer itself was still stored
  } finally {
    bot.stop();
    globalThis.WebSocket = RealSocket;
  }
});

test("HOST=localhost listens on 127.0.0.1, and the start line says where the bot really listens", async () => {
  const port = freePort();
  const lines: any[] = [];
  const bot = createBot({ info: info("where"), scopes: [], ...minimalCommands }, { config: { port, dbPath: ":memory:", publicUrl: `http://localhost:${port}`, host: "localhost" }, logSink: (_l, line) => void lines.push(JSON.parse(line)) });
  try {
    bot.start();
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect(lines.find((l) => l.event === "bot.started")).toMatchObject({ host: "127.0.0.1", port });
  } finally {
    bot.stop();
  }
});

test("a clientIp that returns something other than text is pointed out, once", async () => {
  const lines: any[] = [];
  const t = testBot((o: BotOptions) => createBot({ info: info("asyncip"), scopes: [], ...minimalCommands, clientIp: (async () => "203.0.113.9") as any }, { ...o, logSink: (_l, line) => void lines.push(JSON.parse(line)) }));
  for (let i = 0; i < 3; i++) expect((await t.bot.app.handle(new Request("http://localhost/api/control/nope"))).status).toBe(404);
  expect(lines.filter((l) => l.event === "web.client_ip_misconfigured")).toHaveLength(1);
});

test("a database readable by its group only is taken as intended: no warning", async () => {
  const { chmodSync } = await import("node:fs");
  const path = join(tmpdir(), `sdk-mode-group-${crypto.randomUUID()}.sqlite`);
  const lines: any[] = [];
  const open = () => createBot({ info: info("group"), scopes: [], ...minimalCommands }, { config: { dbPath: path, publicUrl: "http://localhost" }, logSink: (_l, line) => void lines.push(JSON.parse(line)) });
  open().db.$client.close();
  chmodSync(path, 0o640);
  open().db.$client.close();
  expect(lines.filter((l) => l.event === "db.permissions_misconfigured")).toEqual([]);
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});

test("the control page is served at /control only: a secret in the path is never a page", async () => {
  const t = testBot((o: BotOptions) => createBot({ info: info("site"), scopes: [], ...minimalCommands }, { ...o, logSink: () => {} }));
  const page = await t.bot.app.handle(new Request("http://localhost/control"));
  expect([200, 404]).toContain(page.status); // 404 when the bot has no site built; never a different page
  expect((await t.bot.app.handle(new Request("http://localhost/control/some-secret"))).status).toBe(404);
});

test("every answer says nosniff; the pages that show a control link can't be framed, cached or leak a referrer", async () => {
  const dist = join(tmpdir(), `site-${crypto.randomUUID()}`);
  await Bun.write(join(dist, "installed.html"), "<p>installed</p>");
  await Bun.write(join(dist, "control.html"), "<p>control</p>");
  await Bun.write(join(dist, "index.html"), "<p>home</p>");
  try {
    const t = testBot((o: BotOptions) =>
      createBot({ info: info("headers"), scopes: [], ...minimalCommands, webDist: dist, control: { web: true } } as any, { ...o, logSink: () => {} }),
    );
    for (const path of ["/installed", "/control"]) {
      const res = await t.bot.app.handle(new Request(`http://localhost${path}`));
      expect(res.status, path).toBe(200);
      expect(res.headers.get("x-frame-options"), path).toBe("DENY");
      expect(res.headers.get("content-security-policy"), path).toBe("frame-ancestors 'none'");
      expect(res.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(res.headers.get("cache-control"), path).toBe("no-store");
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
    }
    const home = await t.bot.app.handle(new Request("http://localhost/"));
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    expect(home.headers.get("x-frame-options")).toBeNull(); // a bot's own pages may be embedded
    const health = await t.bot.app.handle(new Request("http://localhost/health"));
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("a token answer without both tokens is refused, never stored over a working install's", async () => {
  const { createOAuth } = await import("../../src/joystick/oauth");
  for (const body of [{}, { access_token: "a" }, { refresh_token: "r" }, { access_token: "", refresh_token: "r" }, { access_token: 1, refresh_token: "r" }]) {
    const oauth = createOAuth({ clientId: "i", clientSecret: "s", publicUrl: "http://localhost" }, [], async () => json({ ...body, expires_in: 3600 }));
    await expect(oauth.refresh("old")).rejects.toThrow("no access token or refresh token");
    await expect(oauth.exchangeCode("code")).rejects.toThrow("no access token or refresh token");
  }
  const ok = createOAuth({ clientId: "i", clientSecret: "s", publicUrl: "http://localhost" }, [], async () => json({ access_token: "a", refresh_token: "r", expires_in: "nonsense" }));
  const tokens = await ok.refresh("old");
  expect(tokens.expiresAt).toBeLessThanOrEqual(Date.now()); // an expiry that can't be read is taken as now: refreshed early, never late
});
