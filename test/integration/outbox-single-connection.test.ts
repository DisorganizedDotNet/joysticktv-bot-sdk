// Two things, against a fake Joystick with real sockets, real HTTP and a real SQLite file:
// chat that was waiting to go out survives a restart (and is said once), and one connection can serve the whole bot.
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, defineCommands, wordCommands, type Bot } from "../../src";
import { MAX_WAIT_MS } from "../../src/runtime/outbox";
import { fakeJoystick } from "./fake-joystick";

// Each wait below has its own limit and says what it was waiting for; the test's limit is only a backstop.
setDefaultTimeout(30_000);

/** What the bots under test logged, newest last: printed when a wait runs out, so a failure explains itself. */
const recent: any[] = [];
/** What each test's fake Joystick and bots looked like, for the same printout. */
const describeWorld: (() => string)[] = [];
const until = async (what: () => boolean, ms = 6000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (what()) return true;
    await Bun.sleep(20);
  }
  if (what()) return true;
  console.error(`waited ${ms} ms for: ${what}\n${describeWorld.map((d) => `  ${d()}`).join("\n")}\n` + recent.slice(-40).map((l) => `  ${l.t - start}ms ${l.level} ${l.event} ${l.install ?? ""} ${l.channel ?? ""} ${l.code ?? ""} ${(l.msg ?? "").slice(0, 90)} ${l.err ?? ""}`).join("\n"));
  return false;
};
// Everything a test started is fully stopped before the next one begins.
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) {
    try {
      await f();
    } catch {}
  }
});

function world() {
  const joystick = fakeJoystick();
  joystick.takeOverSockets();
  const path = join(tmpdir(), `sdk-outbox-${crypto.randomUUID()}.sqlite`);
  cleanup.push(() => {
    joystick.stop();
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  });
  const counted: string[] = [];
  const logs: any[] = [];
  const botPorts: number[] = [];
  describeWorld.length = 0;
  describeWorld.push(() => `fake Joystick on port ${joystick.port}: token requests ${JSON.stringify(joystick.tokenCalls)}, sockets ${joystick.sockets.size}, REST calls ${joystick.rest.length}; bots on ports ${botPorts.join(", ")}`);
  let failNext = false;
  /** Runs inside the tip handler (so inside its transaction), with a way to say something in chat. */
  let inside: ((say: (text: string) => void) => void) | undefined;
  /** `blockToken`: refresh requests carrying this text get a 503 (Joystick having a bad minute for one install). */
  const state = { blockToken: "" };
  function bot(config: Record<string, unknown> = {}): { bot: Bot } {
    const b = createBot(
      {
        info: { name: "Ping", slug: "ping", emoji: "🏓", operatorName: "Test", contactEmail: "" },
        scopes: ["chat:read", "chat:write"],
        commands: wordCommands("ping", { "": { what: "Pong", reply: "chat" } }, { bareId: "status" }),
        handlers: { status: (ctx) => ctx.reply("pong") },
        onTip: (ctx, t) => {
          ctx.say(`thanks for ${t.amount}`);
          if (failNext) {
            failNext = false;
            throw new Error("not this time");
          }
          inside?.((text) => ctx.say(text));
          counted.push(`${t.channelId}:${t.amount}`);
        },
      },
      {
        config: { port: joystick.freePort(), host: "127.0.0.1", dbPath: path, publicUrl: "http://127.0.0.1", clientId: "id", clientSecret: "secret", sendIntervalMs: 50, ...config },
        fetch: (u: string, init?: RequestInit) => (state.blockToken && String(init?.body ?? "").includes(state.blockToken) ? Promise.resolve(new Response("busy", { status: 503 })) : joystick.fetch(u, init)),
        logSink: (_level, line) => {
          const entry = JSON.parse(line);
          logs.push(entry);
          recent.push({ t: Date.now(), ...entry });
        },
      },
    );
    b.start();
    botPorts.push(b.app.server!.port!);
    cleanup.push(async () => {
      // The web server first, and wait for it: `bot.stop()` closes it without waiting.
      if (b.app.server) await b.app.stop().catch(() => {});
      b.stop();
    });
    return { bot: b };
  }
  /** A streamer approves the bot: Joystick sends them back to the bot's callback (handed straight to the bot's app). */
  const install = async (b: { bot: Bot }, channel: string) => {
    const res = await b.bot.app.handle(new Request(`http://127.0.0.1/callback?code=${joystick.approve(channel)}&state=x`));
    expect(res.status).toBe(302);
    // A failed install redirects too, with the reason after the #: say so here, not at whatever the test waits for next.
    expect(res.headers.get("location")).toBe(`/installed#c=${channel}`);
  };
  const tip = (channel: string, id: string, amount: number) => joystick.emit({ type: "tipped", id, channel_id: channel, text: "", data: { who: "kat", how_much: amount, tip_menu_item: null, is_test: false } });
  const chat = (channel: string, text: string, id: string) =>
    joystick.emit({ type: "new_message", id, channel_id: channel, text, data: { author: { username: "viewer", badges: {} }, streamer: { username: "s" }, text, visibility: "public" } });
  const said = (channel: string) => joystick.actions.filter((a) => a.channel === channel && a.data.action === "send_message").map((a) => a.data.text as string);
  const rows = (sql: string) => {
    const db = new Database(path, { readonly: true });
    try {
      return db.query(sql).all() as any[];
    } finally {
      db.close();
    }
  };
  return { joystick, path, counted, logs, state, bot, install, tip, chat, said, rows, failNextTip: () => (failNext = true), onCounted: (fn: typeof inside) => void (inside = fn) };
}

// ---------- chat that was waiting survives a restart ----------

test("chat waiting to go out when the bot stops is said after the restart, once; what is too old by then is not", async () => {
  const w = world();
  const a = w.bot({ sendIntervalMs: 60_000 }); // slow: only the first message of a burst goes out
  await w.install(a, "chA");
  expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
  for (const [id, amount] of [["t1", 10], ["t2", 20], ["t3", 30], ["t4", 40]] as const) w.tip("chA", id, amount);
  expect(await until(() => w.counted.length === 4 && w.said("chA").length === 1)).toBe(true);
  expect(w.said("chA")).toEqual(["thanks for 10"]);
  expect(w.rows("SELECT text FROM outgoing_messages ORDER BY id").map((r) => r.text)).toEqual(["thanks for 20", "thanks for 30", "thanks for 40"]);

  // The bot stops without getting to send them (a deploy, a crash).
  a.bot.stop();
  a.bot.db.$client.close();
  // One of them has been waiting too long by the time the bot is back.
  const db = new Database(w.path);
  db.run("UPDATE outgoing_messages SET at = at - ? WHERE text = 'thanks for 30'", [MAX_WAIT_MS + 1000]);
  db.close();

  const b = w.bot();
  expect(await until(() => w.said("chA").length === 3)).toBe(true);
  await Bun.sleep(300);
  expect(w.said("chA")).toEqual(["thanks for 10", "thanks for 20", "thanks for 40"]);
  expect(w.rows("SELECT count(*) AS n FROM outgoing_messages")[0].n).toBe(0);
  expect(w.counted).toEqual(["chA:10", "chA:20", "chA:30", "chA:40"]); // the tips themselves: once each, not again
  void b;
});

test("what a tip's handler says is saved with what it counted: a failed run leaves nothing waiting, the retry says it once", async () => {
  const w = world();
  const a = w.bot();
  await w.install(a, "chA");
  expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
  w.failNextTip();
  w.tip("chA", "f1", 77);
  expect(await until(() => w.logs.some((l) => l.event === "tip.retrying"))).toBe(true);
  expect(w.rows("SELECT count(*) AS n FROM outgoing_messages")[0].n).toBe(0); // rolled back with the rest
  expect(w.said("chA")).toEqual([]);
  expect(await until(() => w.counted.length === 1, 8000)).toBe(true);
  expect(await until(() => w.said("chA").length === 1)).toBe(true);
  await Bun.sleep(200);
  expect(w.said("chA")).toEqual(["thanks for 77"]);
  expect(w.rows("SELECT count(*) AS n FROM outgoing_messages")[0].n).toBe(0);
});

test("chat still goes out while the connection is away (each channel's own token, over REST); removing the bot from a channel removes what was waiting for it", async () => {
  const w = world();
  const a = w.bot({ sendIntervalMs: 60_000 }); // slow: only the first message of a burst goes out
  await w.install(a, "chA");
  await w.install(a, "chB");
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  // The connection drops and doesn't come back for now; REST still works.
  const carrierToken = [...w.joystick.sockets][0].data.token;
  w.state.blockToken = "nothing-matches";
  for (const ws of w.joystick.sockets) ws.close(1006, "gone");
  expect(await until(() => w.logs.some((l) => l.event === "gateway.disconnected"))).toBe(true);
  a.bot.rt.say("chA", "first a");
  a.bot.rt.say("chA", "second a");
  a.bot.rt.say("chB", "hello b");
  expect(await until(() => w.said("chA").length === 1 && w.said("chB").length === 1)).toBe(true);
  expect(w.rows("SELECT channel_id, text FROM outgoing_messages")).toEqual([{ channel_id: "chA", text: "second a" }]);
  void carrierToken;

  a.bot.handleEvent({ type: "uninstalled", id: "u1", channel_id: "chA", text: "", data: { username: "a" } });
  expect(await until(() => w.rows("SELECT count(*) AS n FROM outgoing_messages")[0].n === 0)).toBe(true);
  expect(w.said("chA")).toEqual(["first a"]);
});

test("what a tip's handler says is on record before the handler's transaction ends, so a stop right after the commit can't lose it", async () => {
  const w = world();
  const a = w.bot();
  await w.install(a, "chA");
  expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
  // Looked at from inside the handler, through the bot's own connection: the thank-you is already a row.
  let rowsSeenInside = -1;
  w.onCounted(() => (rowsSeenInside = a.bot.rt.store.outgoing.count()));
  w.tip("chA", "r1", 15);
  expect(await until(() => w.counted.length === 1)).toBe(true);
  expect(rowsSeenInside).toBe(1);
});

test("text said inside a transaction the handler itself rolled back is not sent, and doesn't swallow what is said next", async () => {
  const w = world();
  const a = w.bot();
  await w.install(a, "chA");
  expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
  w.onCounted((say) => {
    try {
      a.bot.db.transaction(() => {
        say("part one, undone");
        throw new Error("the handler changes its mind");
      });
    } catch {}
    say("part two");
  });
  w.tip("chA", "rb1", 15);
  expect(await until(() => w.said("chA").includes("part two"))).toBe(true);
  await Bun.sleep(300);
  expect(w.said("chA").sort()).toEqual(["part two", "thanks for 15"]);
  expect(w.rows("SELECT count(*) AS n FROM outgoing_messages")[0].n).toBe(0);
});

test("the same words rolled back for one viewer and then said to another, or to the whole chat, go only where they were finally meant", async () => {
  const w = world();
  const a = w.bot();
  await w.install(a, "chA");
  expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
  const rt = a.bot.rt;
  w.onCounted(() => {
    try {
      a.bot.db.transaction(() => {
        rt.say("chA", "your link", "whisper", "alice");
        throw new Error("undone");
      });
    } catch {}
    rt.say("chA", "your link", "whisper", "bob");
    try {
      a.bot.db.transaction(() => {
        rt.say("chA", "a secret", "command"); // to the whole chat, undone
        throw new Error("undone");
      });
    } catch {}
    rt.say("chA", "a secret", "whisper", "carol");
  });
  w.tip("chA", "wb1", 15);
  expect(await until(() => w.joystick.actions.filter((x) => x.data.action === "send_whisper").length === 2)).toBe(true);
  await Bun.sleep(400);
  const out = w.joystick.actions.filter((x) => x.data.text === "your link" || x.data.text === "a secret").map((x) => `${x.data.action} ${x.data.username ?? "everyone"}: ${x.data.text}`);
  expect(out.sort()).toEqual(["send_whisper bob: your link", "send_whisper carol: a secret"]);
});

test("a whisper that was waiting is still a whisper, to the same viewer, after a restart", async () => {
  const w = world();
  const a = w.bot({ sendIntervalMs: 60_000 });
  await w.install(a, "chA");
  expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
  a.bot.rt.say("chA", "first, goes out at once");
  a.bot.rt.say("chA", "for your eyes only", "whisper", "kat");
  expect(await until(() => w.said("chA").length === 1)).toBe(true);
  a.bot.stop();
  a.bot.db.$client.close();
  w.bot();
  expect(await until(() => w.joystick.actions.some((x) => x.data.action === "send_whisper"))).toBe(true);
  expect(w.joystick.actions.filter((x) => x.data.text === "for your eyes only").map((x) => [x.data.action, x.data.username, x.channel])).toEqual([["send_whisper", "kat", "chA"]]);
});

// ---------- one connection for the whole bot ----------

test("single connection: one socket serves every install; each channel's events are handled once and its chat goes out for the right channel", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB", "chC"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  await Bun.sleep(300);
  expect(w.joystick.sockets.size).toBe(1);
  const carrierToken = [...w.joystick.sockets][0].data.token;

  w.chat("chB", "!ping", "m1");
  w.chat("chC", "!ping", "m2");
  w.tip("chC", "s1", 5);
  w.tip("chZ", "s2", 99); // a channel this bot has no install for (the same application, installed elsewhere)
  expect(await until(() => w.said("chB").length === 1 && w.said("chC").length === 2)).toBe(true);
  await Bun.sleep(200);
  expect(w.said("chB")).toHaveLength(1);
  expect(w.said("chC")).toHaveLength(2);
  expect(w.said("chC")).toContain("thanks for 5");
  expect(w.said("chA")).toEqual([]);
  expect(w.counted).toEqual(["chC:5"]);
  // The connection only brings events in: every channel's chat went out over REST with that channel's own token.
  expect(w.joystick.actions.every((x) => x.via === "rest" && x.viaToken === w.joystick.installs.get(x.channel)!.access)).toBe(true);
  void carrierToken;

  // Every install's token is still looked after: REST calls use the channel's own.
  await a.bot.rt.joystickApi("chC", "GET", "/me/stream");
  expect(w.joystick.rest.at(-1)!.auth).toBe(`Bearer ${w.joystick.installs.get("chC")!.access}`);
  a.bot.heartbeat();
  expect(w.logs.filter((l) => l.event === "bot.reported").at(-1)).toMatchObject({ installs: 3, connected: 3 });
});

test("single connection: when the streamer whose install carries the connection removes the bot, another install takes over", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB", "chC"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  const first = [...w.joystick.sockets][0].data.token;
  const carrierChannel = [...w.joystick.installs.values()].find((i) => i.access === first)!.channel;
  const others = ["chA", "chB", "chC"].filter((c) => c !== carrierChannel);

  w.joystick.emit({ type: "uninstalled", id: "u1", channel_id: carrierChannel, text: "", data: { username: "x" } });
  expect(await until(() => [...w.joystick.sockets].some((s) => s.data.subscribed && s.data.token !== first))).toBe(true);
  await Bun.sleep(300);
  expect(w.joystick.sockets.size).toBe(1);
  w.chat(others[0]!, "!ping", "m1");
  w.chat(others[1]!, "!ping", "m2");
  w.chat(carrierChannel, "!ping", "m3"); // no longer this bot's
  expect(await until(() => w.said(others[0]!).length === 1 && w.said(others[1]!).length === 1)).toBe(true);
  await Bun.sleep(200);
  expect(w.said(carrierChannel)).toEqual([]);
  expect(w.logs.some((l) => l.event === "install.connection_changed")).toBe(true);
});

test("single connection: when Joystick refuses the carrying install's token and no new one can be had, another install takes over and nothing is removed", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  const first = [...w.joystick.sockets][0];
  const carrier = [...w.joystick.installs.values()].find((i) => i.access === first.data.token)!;
  const other = carrier.channel === "chA" ? "chB" : "chA";

  // Joystick refuses the carrier's token (closes as unauthorized) and its token endpoint answers 503 for that install.
  carrier.active = false;
  w.state.blockToken = `refresh-${carrier.channel}`;
  first.close(4401, "unauthorized");
  expect(await until(() => [...w.joystick.sockets].some((s) => s.data.subscribed && s.data.token === w.joystick.installs.get(other)!.access), 8000)).toBe(true);
  w.chat(other, "!ping", "m1");
  expect(await until(() => w.said(other).length === 1)).toBe(true);
  expect(a.bot.rt.store.installs.all().map((i) => i.channelId).sort()).toEqual(["chA", "chB"]); // refused is not revoked
  expect(w.joystick.sockets.size).toBe(1);
});

test("single connection: if removing the carrying install fails half-way (a busy database), another install still takes over", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB", "chC"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  const first = [...w.joystick.sockets][0].data.token;
  const carrierChannel = [...w.joystick.installs.values()].find((i) => i.access === first)!.channel;
  const other = ["chA", "chB", "chC"].find((c) => c !== carrierChannel)!;
  const installs = a.bot.rt.store.installs as any;
  const realRemove = installs.remove;
  installs.remove = () => {
    throw new Error("database is locked");
  };
  w.joystick.emit({ type: "uninstalled", id: "u1", channel_id: carrierChannel, text: "", data: { username: "x" } });
  expect(await until(() => [...w.joystick.sockets].some((s) => s.data.subscribed && s.data.token !== first))).toBe(true);
  installs.remove = realRemove;
  w.chat(other, "!ping", "m1");
  expect(await until(() => w.said(other).length === 1)).toBe(true);
});

test("a failure in the last part of an install's set-up doesn't stop its connection starting", async () => {
    const w = world();
    const a = w.bot();
    const channels = a.bot.rt.store.channels as any;
    const realSetScope = channels.setScope;
    // The install callback records the scope first; the call that fails is the one made while the connection is
    // being started.
    let calls = 0;
    channels.setScope = (...args: unknown[]) => {
      if (++calls === 2) throw new Error("database is locked");
      return realSetScope(...args);
    };
    await w.install(a, "chA");
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(await until(() => w.joystick.subscribed("chA") === 1)).toBe(true);
    expect(w.logs.filter((l) => l.event === "install.setup_failed")).toHaveLength(1);
    w.chat("chA", "!ping", "m1");
    expect(await until(() => w.said("chA").length === 1)).toBe(true);
  });

test("single connection: the heartbeat says nobody is connected while the one connection is down", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  const beat = () => (a.bot.heartbeat(), w.logs.filter((l) => l.event === "bot.reported").at(-1));
  expect(await until(() => beat().connected === 2)).toBe(true); // the bot has heard the subscription was confirmed
  expect(beat()).toMatchObject({ installs: 2, connected: 2 });
  for (const i of w.joystick.installs.values()) i.active = false; // Joystick turns everyone away for now
  w.state.blockToken = "refresh-";
  [...w.joystick.sockets][0].close(1006, "gone");
  expect(await until(() => beat().connected === 0)).toBe(true);
  expect(beat()).toMatchObject({ installs: 2, connected: 0 });
});

test("a bot holds one connection to Joystick, however many channels install it, and answers each channel over it", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB", "chC"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  await Bun.sleep(200); // nothing opens a second one later
  expect([...w.joystick.sockets].length).toBe(1);
  w.chat("chB", "!ping", "m1");
  w.chat("chC", "!ping", "m2");
  expect(await until(() => w.said("chB").length === 1 && w.said("chC").length === 1)).toBe(true);
});

test("when the database can't take a record, every channel's queue backs off together, and both set-up steps of an install are tried", async () => {
  const w = world();
  const a = w.bot();
  // The first set-up step fails for chA; the second (asking Joystick whether the channel is live) must still happen.
  const channels = a.bot.rt.store.channels as any;
  const realSetScope = channels.setScope;
  let calls = 0;
  channels.setScope = (...args: unknown[]) => {
    if (++calls === 2) throw new Error("database is locked");
    return realSetScope(...args);
  };
  await w.install(a, "chA");
  await w.install(a, "chB");
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  expect(await until(() => w.joystick.rest.filter((r) => r.path === "/api/v1/me/stream").length >= 2)).toBe(true);

  const outgoing = a.bot.rt.store.outgoing as any;
  const realAdd = outgoing.add;
  let adds = 0;
  outgoing.add = () => {
    adds++;
    throw new Error("database is locked");
  };
  a.bot.rt.say("chA", "one");
  a.bot.rt.say("chB", "two");
  a.bot.rt.say("chA", "three");
  outgoing.add = realAdd;
  expect(await until(() => w.said("chA").length === 2 && w.said("chB").length === 1)).toBe(true);
  expect(adds).toBe(1); // one failed try for the whole bot, not one per channel or per message
  expect(w.logs.filter((l) => l.event === "outbox.journal_failed")).toHaveLength(1);
});

test("a bot restarted with several installs opens one connection, and every channel is heard and answered", async () => {
  const w = world();
  const a = w.bot();
  for (const ch of ["chA", "chB", "chC"]) await w.install(a, ch);
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  a.bot.stop();
  a.bot.db.$client.close();
  expect(await until(() => [...w.joystick.sockets].length === 0)).toBe(true);

  w.bot(); // the restart: every stored install starts at once
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  await Bun.sleep(300);
  expect([...w.joystick.sockets].length).toBe(1);
  for (const [ch, id] of [["chA", "r1"], ["chB", "r2"], ["chC", "r3"]] as const) w.chat(ch, "!ping", id);
  expect(await until(() => ["chA", "chB", "chC"].every((ch) => w.said(ch).length === 1))).toBe(true);
});

test("a streamer installing while the bot runs adds no connection, and their channel is heard on the one there is", async () => {
  const w = world();
  const a = w.bot();
  await w.install(a, "chA");
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  await w.install(a, "chB");
  await Bun.sleep(300);
  expect([...w.joystick.sockets].length).toBe(1);
  w.chat("chB", "!ping", "n1");
  expect(await until(() => w.said("chB").length === 1)).toBe(true);
  w.tip("chB", "nt1", 25);
  expect(await until(() => w.counted.includes("chB:25"))).toBe(true);
});

test("a gateway-only action (unmute) is sent only for the channel whose token opened the connection; for the others it is false, not refused", async () => {
  const w = world();
  const a = w.bot();
  await w.install(a, "chA");
  await w.install(a, "chB");
  expect(await until(() => [...w.joystick.sockets].filter((s) => s.data.subscribed).length === 1)).toBe(true);
  const carrierChannel = [...w.joystick.installs.values()].find((i) => i.access === [...w.joystick.sockets][0].data.token)!.channel;
  const other = carrierChannel === "chA" ? "chB" : "chA";
  const beat = () => (a.bot.heartbeat(), w.logs.filter((l) => l.event === "bot.reported").at(-1));
  expect(await until(() => beat().connected === 2)).toBe(true); // the bot has heard its subscription confirmed
  expect(a.bot.rt.joystick(carrierChannel).moderation.unmute("kat")).toBe(true);
  expect(a.bot.rt.joystick(other).moderation.unmute("kat")).toBe(false);
  expect(await until(() => w.joystick.actions.some((x) => x.data.action === "unmute_user"))).toBe(true);
  expect(w.logs.filter((l) => l.event === "gateway.action_refused")).toEqual([]);
});
