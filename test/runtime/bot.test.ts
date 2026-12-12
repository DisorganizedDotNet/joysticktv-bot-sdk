import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { action, amount, commandDocs, createBot, defineCommands, wordCommands, isStreamEnd, isStreamStart, JoystickApiError, length, number, optional, parseChat, percent, text, user, type BotOptions, createControlClient } from "../../src";
import { minimalCommands, testBot } from "../../src/testing/test-bot";


// A tiny bot that exercises every SDK feature.
const echoCommands = wordCommands(
  "echo",
  {
    "": { what: "What's going on", reply: "whisper" },
    help: { what: "Lists the commands", reply: "whisper", cooldown: 30, whilePaused: true },
    say: { what: "Repeats what you say", args: [text("words")], reply: "chat", cooldown: 10 },
    who: { what: "Shows a username", args: [user("name")], reply: "chat" },
    add: { what: "Adds an item", args: [amount("goal"), text("item")], reply: "chat" },
    show: { what: "Shows one item", args: [number("item")], reply: "whisper" },
    start: { what: "Starts something", who: "mods", args: [optional(length("length")), text("title")], reply: "whisper" },
    sale: { what: "Starts a sale", who: "mods", args: [length("length"), percent("off")], reply: "whisper" },
    modonly: { what: "Mods only", who: "mods", reply: "whisper" },
    boss: { what: "Streamer only", who: "streamer", reply: "whisper" },
    oops: { what: "Always fails", reply: "chat" },
    boom: { what: "Throws", reply: "chat" },
    bid: { what: "Exempt from the channel cap", cooldown: 5, channelLimit: false, reply: "chat" },
    once: { what: "Channel cooldown", channelCooldown: 60, reply: "chat" },
    overlay: { what: "Whispers the overlay link", who: "mods", reply: "whisper", whilePaused: true },
    control: { what: "Whispers the control link", who: "mods", reply: "whisper", whilePaused: true },
  },
  { bareId: "status", onUnmatched: "help" },
);

function makeEcho(opts: BotOptions) {
  const tips: string[] = [];
  const bot = createBot(
    {
      info: { name: "Echo", slug: "echo", emoji: "🔊", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read", "chat:write", "stream:read", "chat:whisper:write"],
      settings: {
        loud: { type: "boolean", label: "Shout", default: false },
        prefix: { type: "select", label: "Prefix", default: "say", options: [{ value: "say", label: "Say" }, { value: "yell", label: "Yell" }] },
      },
      commands: echoCommands,
      handlers: {
        status: (ctx) => ctx.reply("all quiet"),
        say: (ctx, { words }) => ctx.reply(`${ctx.settings.prefix}: ${ctx.settings.loud ? `${words}`.toUpperCase() : words}`),
        who: (ctx, { name }) => ctx.reply(`user=${name}`),
        add: (ctx, { goal, item }) => ctx.reply(`add ${goal} ${item}`),
        show: (ctx, { item }) => ctx.reply(`show ${item}`),
        start: (ctx, { length, title }) => ctx.reply(`start ${length ?? "-"} ${title}`),
        sale: (ctx, { length, off }) => ctx.reply(`sale ${length}m ${off}%`),
        modonly: (ctx) => ctx.reply("mod ok"),
        boss: (ctx) => ctx.reply("boss ok"),
        oops: (ctx) => ctx.fail("nope"),
        boom: () => {
          throw new Error("kaboom");
        },
        bid: (ctx) => ctx.reply(`bid ${ctx.user.username}`),
        once: (ctx) => ctx.reply("once"),
        help: (ctx) => ctx.help(),
        overlay: (ctx) => ctx.sendOverlayLink(),
        control: (ctx) => ctx.sendControlLink(),
      },
      control: {
        web: true,
        chat: { trigger: "!echo" },
        actions: {
          shout: action({ what: "Says something in chat", args: [text("words")], run: (ctx, { words }) => (ctx.say(`${words}`.toUpperCase()), { ok: true, message: "Shouted." }) }),
          peek: action({ what: "Mods can look", who: "mods", readOnly: true, run: () => ({ ok: true, message: "peeked", data: { n: 1 } }) }),
        },
      },
      about: (ctx) => `Echo repeats things${ctx.settings.loud ? " LOUDLY" : ""}.`,
      overlayUrl: (ch) => `https://bot.test/overlay?channel=${ch}`,
      overlaySize: { width: 400, height: 300 },
      onTip: (ctx, tip) => {
        tips.push(`${tip.username}:${tip.amount}`);
        ctx.say(`thanks ${tip.username}`);
      },
      routes: () => new Elysia().get("/api/tips", () => tips),
      links: (ch) => [{ label: "Overlay", url: `https://bot.test/overlay?channel=${ch}` }],
    },
    opts,
  );
  return bot;
}

let t: ReturnType<typeof testBot<ReturnType<typeof makeEcho>>>;
const createControlClientFor = (secret: string) => createControlClient({ secret, baseUrl: "http://bot.test", fetch: ((i: string, init?: RequestInit) => t.bot.app.handle(new Request(i, init))) as typeof fetch });
beforeEach(() => {
  t = testBot(makeEcho);
});
const WHISPER = "chat:read chat:write chat:whisper:write";
const tick = () => Bun.sleep(5);

describe("pipeline", () => {
  test("verbs reply, and viewer text is made safe", () => {
    t.chat("bob", "!echo say hello @everyone https://x.com");
    expect(t.take()).toEqual(["say: hello"]);
  });

  test("only the bot's own word counts", () => {
    t.chat("bob", "!echoes say hi");
    t.chat("bob", "say hi");
    t.chat("bob", "hey !echo say hi");
    expect(t.take()).toEqual([]);
    t.chat("bob", "!ECHO SAY hi");
    expect(t.take()).toEqual(["say: hi"]);
  });

  test("bots are ignored", () => {
    t.chat("otherbot", "!echo say hi", { badges: ["bot"] });
    expect(t.take()).toEqual([]);
  });

  test("per-viewer cooldown per verb, mods exempt", () => {
    t.chat("bob", "!echo say a");
    t.chat("bob", "!echo say b");
    t.chat("bob", "!echo show 1"); // another verb has its own cooldown
    t.chat("alice", "!echo say c");
    t.chat("mod1", "!echo say d", { badges: ["mod"] });
    t.chat("mod1", "!echo say e", { badges: ["mod"] });
    expect(t.take()).toEqual(["say: a", "show 1", "say: c", "say: d", "say: e"]);
    t.advance(10);
    t.chat("bob", "!echo say f");
    expect(t.take()).toEqual(["say: f"]);
  });

  test("the streamer can tune each verb's cooldown, and mod-only verbs have none", () => {
    const keys = Object.keys(t.bot.rt.settingsFor(t.CHANNEL));
    expect(keys.filter((k) => k.startsWith("cooldown:"))).toEqual(
      ["status", "help", "say", "who", "add", "show", "oops", "boom", "bid", "once"].map((v) => `cooldown:${v}`),
    );
  });

  test("channel-wide limit per minute", () => {
    for (let i = 0; i < 25; i++) t.chat(`viewer${i}`, `!echo say ${i}`);
    expect(t.take()).toHaveLength(20);
    t.advance(60);
    t.chat("late", "!echo say yes");
    expect(t.take()).toEqual(["say: yes"]);
  });

  test("verbs with channelLimit: false skip the channel cap but keep viewer cooldowns", () => {
    for (let i = 0; i < 25; i++) t.chat(`viewer${i}`, `!echo bid`);
    expect(t.take()).toHaveLength(25);
    t.chat("viewer0", "!echo bid");
    expect(t.take()).toEqual([]);
    // They don't use up the cap for other verbs either.
    t.chat("bob", "!echo say still");
    expect(t.take()).toEqual(["say: still"]);
  });

  test("roles: mods includes the streamer; viewers asking for a mod verb get nothing", () => {
    t.chat("bob", "!echo modonly");
    t.chat("bob", "!echo boss");
    t.chat("mod1", "!echo boss", { badges: ["mod"] });
    t.chat("Host", "!echo modonly", { badges: ["streamer"] });
    t.chat("Host", "!echo boss", { badges: ["streamer"] });
    expect(t.take()).toEqual(["mod ok", "boss ok"]);
  });

  test("channel cooldown applies to everyone", () => {
    t.chat("Host", "!echo once", { badges: ["streamer"] });
    t.chat("bob", "!echo once");
    expect(t.take()).toEqual(["once"]);
  });

  test("a throwing handler doesn't break anything", () => {
    t.chat("bob", "!echo boom");
    t.chat("alice", "!echo say still here");
    expect(t.take()).toEqual(["say: still here"]);
  });

  test("tips reach the bot once, even if the event repeats", () => {
    t.tip("bob", 50, { id: "e1" });
    t.tip("bob", 50, { id: "e1" });
    expect(t.take()).toEqual(["thanks bob"]);
  });

  test("tips from blocked viewers never reach the bot", () => {
    t.bot.rt.store.blocks.add(t.CHANNEL, "Troll");
    t.tip("troll", 500);
    t.tip("bob", 5);
    expect(t.take()).toEqual(["thanks bob"]);
  });

  test("reading settings or saying something doesn't create a channel row", () => {
    t.bot.rt.settingsFor("made-up");
    t.bot.rt.say("made-up", "hi");
    expect(t.bot.rt.store.channels.find("made-up")).toBeUndefined();
  });

  test("blocked viewers and pause", () => {
    t.bot.rt.store.blocks.add(t.CHANNEL, "Bob");
    t.chat("bob", "!echo say hi");
    t.chat("bob", "!echo help");
    expect(t.take()).toEqual([]);

    t.bot.rt.store.channels.setPaused(t.CHANNEL, true);
    t.chat("alice", "!echo say hi");
    t.chat("alice", "!echo");
    t.tip("carol", 5);
    expect(t.take()).toEqual([]); // quiet while paused...
    expect(t.bot.rt.store.seen("probe")).toBe(true);
  });
});

describe("arguments", () => {
  test("typed arguments reach the handler", () => {
    t.chat("bob", "!echo add 1,500 sing a song");
    t.chat("bob", "!echo show #3");
    t.chat("bob", "!echo who @Alice_1");
    t.chat("Host", "!echo start 1h Big Night", { badges: ["streamer"] });
    t.chat("Host", "!echo start 100 Followers", { badges: ["streamer"] }); // no unit: part of the title
    t.chat("Host", "!echo sale 10m 30%", { badges: ["streamer"] });
    expect(t.take()).toEqual(["add 1500 sing a song", "show 3", "user=Alice_1", "start 60 Big Night", "start - 100 Followers", "sale 10m 30%"]);
  });

  test("arguments that don't fit get the usage line, whispered, in plain words (Joystick drops <tags>)", () => {
    t.chat("bob", "!echo add lots sing");
    t.chat("carol", "!echo who b@d!");
    t.chat("dave", "!echo show 2 extra");
    t.chat("Host", "!echo sale 10 30", { badges: ["streamer"] }); // units are required
    t.chat("Host", "!echo start", { badges: ["streamer"] });
    expect(t.take()).toEqual([
      "🔊 Usage: !echo add goal item",
      "🔊 Usage: !echo who name",
      "🔊 Usage: !echo show item",
      "🔊 Usage: !echo sale length off",
      "🔊 Usage: !echo start [length] title",
    ]);
  });
});

describe("replies", () => {
  test("whisper verbs whisper to whoever asked; chat verbs post in chat", async () => {
    t.allowWhispers();
    t.chat("bob", "!echo");
    t.chat("bob", "!echo say hi");
    await tick();
    expect(t.sent.map(({ kind, text, to }) => ({ kind, text, to }))).toEqual([
      { kind: "command", text: "say: hi", to: undefined },
      { kind: "whisper", text: "all quiet", to: "bob" },
    ]);
  });

  test("without the whisper permission, or when the whisper fails, a whispered reply goes to chat", async () => {
    t.chat("bob", "!echo");
    expect(t.take()).toEqual(["all quiet"]);
    t.bot.rt.store.channels.setScope(t.CHANNEL, WHISPER);
    t.whisperFail.status = 422;
    t.chat("alice", "!echo");
    await tick();
    expect(t.sent.map((m) => [m.kind, m.text])).toEqual([["command", "all quiet"]]);
  });

  test("fail() always whispers, even from a chat verb", async () => {
    t.allowWhispers();
    t.chat("bob", "!echo oops");
    await tick();
    expect(t.sent).toMatchObject([{ kind: "whisper", text: "nope", to: "bob" }]);
  });
});

describe("help", () => {
  test("lists what this person can use, whispered, after the bot's about line", async () => {
    t.allowWhispers();
    t.chat("bob", "!echo help");
    await tick();
    const viewer = t.take().join(" ");
    expect(viewer).toStartWith("🔊 Echo repeats things. Commands: !echo · !echo help · !echo say words");
    expect(viewer).toContain("!echo add goal item");
    expect(viewer).not.toContain("modonly");
    expect(viewer).not.toContain("overlay");
    expect(viewer).not.toContain("pause");
    expect(t.sent).toEqual([]);

    t.chat("mod1", "!echo help", { badges: ["mod"] });
    await tick();
    const mod = t.take().join(" ");
    expect(mod).toContain("!echo modonly");
    expect(mod).toContain("!echo start [length] title");
    expect(mod).toContain("!echo overlay");
    expect(mod).toContain("!echo peek"); // a control action mods may run
    expect(mod).not.toContain("!echo boss");
    expect(mod).not.toContain("!echo pause"); // streamer-only control actions

    t.chat("Host", "!echo help", { badges: ["streamer"] });
    await tick();
    const host = t.take().join(" ");
    expect(host).toContain("!echo boss · !echo oops");
    expect(host).toContain("!echo pause");
    expect(host).toContain("!echo set setting value");
  });

  test("long help goes out in parts", async () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`verb${"abcdefghijklmnopqrstuvwxyzabcdefghijklmn"[i]}`, { what: "v", reply: "chat" as const, args: [text("something")] }]));
    const commands = wordCommands("many", { "": { what: "s", reply: "whisper" }, help: { what: "h", reply: "whisper", cooldown: 30 }, ...many }, { bareId: "status" });
    const handlers = Object.fromEntries(Object.keys(commands.commands).map((v) => [v, v === "help" ? (ctx: any) => ctx.help() : () => {}]));
    const b = testBot((opts) => createBot({ info: { name: "Many", slug: "many", emoji: "📚", operatorName: "", contactEmail: "" }, scopes: [], commands, handlers: handlers as any }, opts));
    b.chat("Host", "!many help", { badges: ["streamer"] });
    const parts = b.take();
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(400);
    expect(parts.join(" ")).toContain("!many verbn something");
    expect(parts[1]).toStartWith("📚 !many");
    // Whispered parts go out one after another, so they arrive in order.
    b.allowWhispers();
    b.advance(31);
    b.chat("Host", "!many help", { badges: ["streamer"] });
    await b.flush();
    await b.flush();
    expect(b.sent.filter((m) => m.kind === "whisper").map((m) => m.text)).toEqual(parts);
  });

  test("tuning names and values are checked at startup", () => {
    const make = (tuning: object) => () => testBot((opts) => createBot({ info: { name: "T", slug: "t", emoji: "t", operatorName: "", contactEmail: "" }, scopes: [], ...minimalCommands, tuning: tuning as any }, opts));
    expect(make({ helpChunks: 3 })).toThrow("no such value");
    expect(make({ tickMs: -1 })).toThrow("tickMs");
    expect(make({ tipRetryMs: [1, "x"] })).toThrow("tipRetryMs");
    expect(make({ tickMs: 500 })).not.toThrow();
  });

  test("the chunk size is the bot's tuning", () => {
    const b = testBot((opts) => {
      const commands = wordCommands("tiny", { "": { what: "s", reply: "chat" }, help: { what: "h", reply: "chat" } }, { bareId: "status" });
      return createBot({ info: { name: "Tiny", slug: "tiny", emoji: "🐜", operatorName: "", contactEmail: "" }, scopes: [], commands, handlers: { status: () => {}, help: (ctx) => ctx.help() }, tuning: { helpChunkChars: 20 } }, opts);
    });
    b.chat("bob", "!tiny help");
    expect(b.take()).toEqual(["🐜 Commands: !tiny", "🐜 !tiny help"]);
  });

  test("an unknown verb, or extra words after the bare word, go to onUnmatched (here: help)", () => {
    t.chat("bob", "!echo dance");
    t.advance(31);
    t.chat("alice", "!echo status");
    const out = t.take();
    expect(out).toHaveLength(2);
    for (const o of out) expect(o).toContain("Commands: !echo · !echo help");
  });

  test("object built-ins aren't verbs (__proto__, constructor, toString…)", () => {
    for (const [i, w] of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"].entries()) {
      t.chat(`viewer${i}`, `!echo ${w} 1`);
      expect(t.take()).toEqual([expect.stringContaining("Commands: !echo · !echo help")]);
    }
  });

  test("help has its own cooldown", () => {
    t.chat("bob", "!echo help");
    t.chat("bob", "!echo dance");
    expect(t.take()).toHaveLength(1);
  });

  test("without onUnmatched, words after a command that takes none are just chat", () => {
    const b = testBot((opts) =>
      createBot({ info: { name: "Q", slug: "q", emoji: "🤫", operatorName: "", contactEmail: "" }, scopes: [], commands: wordCommands("q", { "": { what: "s", reply: "chat" } }, { bareId: "status" }), handlers: { status: (ctx) => ctx.reply("q!") } }, opts),
    );
    b.chat("bob", "!q dance");
    b.chat("alice", "!qq");
    expect(b.take()).toEqual(["q!"]);
  });
});

describe("overlay", () => {
  test("ctx.sendOverlayLink whispers the overlay link to the streamer and mods only", async () => {
    t.allowWhispers();
    t.chat("bob", "!echo overlay");
    t.chat("mod1", "!echo overlay", { badges: ["mod"] });
    await tick();
    expect(t.sent).toEqual([{ channelId: "(rest)", kind: "whisper", to: "mod1", text: "🖥️ Echo overlay for OBS (Browser Source, 400 × 300): https://bot.test/overlay?channel=ch1" }]);
  });

  test("without the whisper permission, it says where the link is (no link), even while paused", () => {
    t.bot.rt.store.channels.setPaused(t.CHANNEL, true);
    t.chat("Host", "!echo overlay", { badges: ["streamer"] });
    t.chat("mod1", "!echo overlay", { badges: ["mod"] });
    expect(t.take()).toEqual(["🖥️ The Echo overlay link is on your control page.", "🖥️ The Echo overlay link is on the streamer's control page."]);
  });

  test("an overlay whose size depends on the channel (a look the streamer picked) whispers that channel's size", async () => {
    const b = testBot((opts) =>
      createBot(
        {
          info: { name: "Ov", slug: "ov", emoji: "🖼️", operatorName: "", contactEmail: "" },
          scopes: [],
          commands: wordCommands("ov", { "": { what: "s", reply: "whisper", who: "mods" } }, { bareId: "status" }),
          handlers: { status: (ctx) => ctx.sendOverlayLink() },
          overlayUrl: () => "https://bot.test/o",
          overlaySize: (ch) => (ch === "ch1" ? { width: 960, height: 110 } : { width: 1, height: 1 }),
        },
        opts,
      ),
    );
    b.allowWhispers();
    b.chat("Host", "!ov", { badges: ["streamer"] });
    await tick();
    expect(b.sent.map((s) => s.text)).toEqual(["🖥️ Ov overlay for OBS (Browser Source, 960 × 110): https://bot.test/o"]);
  });

  test("a bot's messages replace the SDK's", () => {
    const b = testBot((opts) =>
      createBot(
        {
          info: { name: "Ov", slug: "ov", emoji: "🖼️", operatorName: "", contactEmail: "" },
          scopes: [],
          commands: wordCommands("ov", { "": { what: "s", reply: "whisper", who: "mods" } }, { bareId: "status" }),
          handlers: { status: (ctx) => ctx.sendOverlayLink() },
          overlayUrl: () => "https://bot.test/o",
          overlaySize: { width: 1, height: 1 },
          messages: { overlayLinkElsewhere: ({ name }) => `Mira tu panel de ${name}.` },
        },
        opts,
      ),
    );
    b.chat("Host", "!ov", { badges: ["streamer"] });
    expect(b.take()).toEqual(["Mira tu panel de Ov."]);
  });
});

describe("command definitions", () => {
  const base = { info: { name: "X", slug: "x", emoji: "x", operatorName: "", contactEmail: "" }, scopes: [] };

  test("definitions are checked", () => {
    expect(() => defineCommands({ a: { trigger: "x", what: "a", reply: "chat" } })).toThrow();
    expect(() => defineCommands({ a: { trigger: "!a", what: "a", reply: "chat" }, b: { trigger: "!A", what: "b", reply: "chat" } })).toThrow();
    expect(() => defineCommands({ a: { trigger: "!a", what: "a" } as any })).toThrow();
    expect(() => defineCommands({ a: { trigger: "!a", what: "a", reply: "chat", args: [text("t"), amount("n")] } })).toThrow("last");
    expect(() => defineCommands({ a: { trigger: "!a", what: "a", reply: "whisper", channelCooldown: 10 } })).toThrow();
    expect(() => defineCommands({ a: { trigger: "!a", what: "a", reply: "chat", channelCooldown: 10 } })).not.toThrow();
    expect(() => defineCommands({ "a b": { trigger: "!a", what: "a", reply: "chat" } })).toThrow();
  });

  test("any trigger works, and the longest one a message starts with wins", () => {
    const b = testBot((opts) =>
      createBot(
        {
          ...base,
          commands: defineCommands({
            pts: { trigger: "!points", what: "p", reply: "chat" },
            board: { trigger: "!points board", what: "b", reply: "chat" },
            redeem: { trigger: "!redeem", what: "r", args: [text("what")], reply: "chat" },
            q: { trigger: "?q", what: "q", reply: "chat" },
          }),
          handlers: { pts: (c) => c.reply("pts"), board: (c) => c.reply("board"), redeem: (c, { what }) => c.reply(`redeem ${what}`), q: (c) => c.reply("q") },
        },
        opts,
      ),
    );
    b.chat("bob", "!points");
    b.chat("alice", "!POINTS board");
    b.chat("carol", "!redeem a hug");
    b.chat("dave", "?q");
    b.chat("erin", "!pointsboard");
    expect(b.take()).toEqual(["pts", "board", "redeem a hug", "q"]);
  });

  test("every command needs a handler, and an overlay needs its size", () => {
    const commands = wordCommands("x", { "": { what: "s", reply: "whisper" }, list: { what: "l", reply: "whisper" } }, { bareId: "status" });
    expect(() => createBot({ ...base, commands, handlers: { status: () => {} } as any }, { config: { dbPath: ":memory:" } })).toThrow('"list"');
    expect(() => createBot({ ...base, commands, handlers: { status: () => {}, list: () => {} }, overlayUrl: () => "u" }, { config: { dbPath: ":memory:" } })).toThrow("overlaySize");
  });

  test("chat control actions can't take a bot command's trigger", () => {
    const commands = wordCommands("x", { "": { what: "s", reply: "whisper" }, pause: { what: "p", reply: "chat" } }, { bareId: "status" });
    expect(() => createBot({ ...base, commands, handlers: { status: () => {}, pause: () => {} }, control: { chat: { trigger: "!x" } } }, { config: { dbPath: ":memory:" } })).toThrow("clashes");
  });

  test("the commands table comes from the same definitions", () => {
    const rows = commandDocs(echoCommands, [{ usage: "!tip <amount>", who: "everyone", reply: "chat", what: "Joystick's tip" }]);
    expect(rows.map((r) => r.usage).slice(0, 5)).toEqual(["!echo", "!echo help", "!echo say <words>", "!echo who <name>", "!echo add <goal> <item>"]);
    expect(rows.find((r) => r.usage.startsWith("!echo start"))).toEqual({ usage: "!echo start [length] <title>", who: "mods", reply: "whisper", what: "Starts something" });
    expect(rows.find((r) => r.usage === "!echo boss")?.who).toBe("streamer");
    expect(rows.find((r) => r.usage === "!echo show <item>")?.reply).toBe("whisper");
    expect(rows.slice(-3).map((r) => r.usage)).toEqual(["!echo overlay", "!echo control", "!tip <amount>"]);
  });
});

describe("control link", () => {
  test("ctx.sendControlLink whispers the link (via Joystick's API) and never posts it publicly", async () => {
    t.install();
    t.chat("bob", "!echo control"); // regular viewers get nothing
    t.bot.rt.store.channels.setScope(t.CHANNEL, WHISPER);
    t.chat("mod1", "!echo control", { badges: ["mod"] });
    await tick();
    expect(t.take()).toEqual([]); // mods: off by default
    t.chat("Host", "!echo control", { badges: ["streamer"] });
    await tick();
    expect(t.sent.at(-1)).toMatchObject({ kind: "whisper", to: "Host", text: `🔒 Echo control page: https://bot.test/control#k=${t.secret()}` });
    expect(t.sent.filter((m) => m.kind !== "whisper" && /https?:/.test(m.text))).toEqual([]); // nothing public with a link
    await t.control().run("settings.set", { values: { modsGetControlLink: true } });
    t.advance(31);
    t.chat("mod1", "!echo control", { badges: ["mod"] });
    await tick();
    expect(t.sent.at(-1)).toMatchObject({ kind: "whisper", to: "mod1" });
  });

  test("without the whisper permission, or if the whisper fails, the public reply says where to get the link (no link)", async () => {
    const hint =
      '🔒 Your Echo control page: in Joystick\'s Bot Marketplace open Echo, press About Bot, then "Install on Joystick.tv" and approve. The page after that shows your private control link.';
    t.install();
    t.chat("Host", "!echo control", { badges: ["streamer"] });
    await tick();
    expect(t.take()).toEqual([hint]);
    t.bot.rt.store.channels.setScope(t.CHANNEL, WHISPER);
    t.whisperFail.status = 422;
    t.advance(31);
    t.chat("Host", "!echo control", { badges: ["streamer"] });
    await tick();
    expect(t.take()).toEqual([hint]);
    expect(t.sent.filter((m) => m.kind === "whisper")).toEqual([]);
  });

  test("with web control off there's no link, no access setting, and no control API", async () => {
    const b = testBot((opts) =>
      createBot(
        {
          info: { name: "Np", slug: "np", emoji: "🚫", operatorName: "", contactEmail: "" },
          scopes: [],
          commands: wordCommands("np", { "": { what: "s", reply: "chat" } }, { bareId: "status" }),
          handlers: { status: (ctx) => ctx.sendControlLink() },
          control: { chat: { trigger: "!np" } },
        },
        opts,
      ),
    );
    b.install();
    b.chat("Host", "!np", { badges: ["streamer"] });
    expect(b.take()).toEqual([]);
    expect(b.bot.rt.control.link(b.CHANNEL)).toBeNull();
    expect(Object.keys(b.bot.rt.settingsFor(b.CHANNEL))).not.toContain("modsGetControlLink");
    expect((await b.control().view()).ok).toBe(false);
    // Chat control still works.
    b.chat("Host", "!np pause", { badges: ["streamer"] });
    await tick();
    expect(b.take()).toEqual(["🚫 Paused."]);
    expect(b.bot.rt.store.channels.get(b.CHANNEL).paused).toBe(true);
  });
});

describe("control", () => {
  test("an unknown secret is not_found", async () => {
    const r = await createControlClientFor("nope").view();
    expect(r).toMatchObject({ ok: false, code: "not_found" });
  });

  test("view, pause, block, settings and replacing the access link, over the web", async () => {
    t.install();
    const c = t.control();
    const v = await c.view();
    if (!v.ok) throw new Error(v.message);
    expect(v.data!.bot.name).toBe("Echo");
    expect(v.data!.paused).toBe(false);
    expect(v.data!.values).toMatchObject({ channelCommandsPerMinute: 20, "cooldown:say": 10, "cooldown:help": 30, loud: false, prefix: "say" });
    expect(v.data!.fields.map((f) => f.key)).toContain("cooldown:say");
    expect(v.data!.fields.map((f) => f.key)).not.toContain("cooldown:modonly");
    expect(v.data!.links[0]?.url).toContain("overlay?channel=ch1");
    expect(v.data!.actions.map((a) => a.id)).toEqual(["view", "settings.set", "pause", "resume", "block", "unblock", "access.replace", "shout", "peek"]);

    expect(await c.run("pause")).toMatchObject({ ok: true, message: "Paused.", data: { paused: true } });
    await c.run("resume");

    expect(await c.run("block", { username: "not a name" })).toMatchObject({ ok: false, code: "bad_arguments" });
    // Offensive names can still be blocked (they just can't be repeated by the bot).
    expect((await c.run("block", { username: "fuckface" })).ok).toBe(true);
    await c.run("unblock", { username: "fuckface" });
    const blocked = await c.run("block", { username: "@Spammer" });
    expect(blocked.ok && (blocked.data as any).blocked.map((b: any) => b.username)).toEqual(["Spammer"]);
    t.chat("spammer", "!echo say hi");
    expect(t.take()).toEqual([]);
    await c.run("unblock", { username: "spammer" });

    expect(await c.run("settings.set", { values: { loud: true, bogus: 1 } })).toMatchObject({ ok: false, code: "bad_arguments" });
    const s = await c.run("settings.set", { values: { loud: true, prefix: "yell" } });
    expect(s.ok && (s.data as any).values).toMatchObject({ loud: true, prefix: "yell" });
    t.chat("bob", "!echo say hi");
    expect(t.take()).toEqual(["yell: HI"]);

    const reset = await c.run("access.replace");
    if (!reset.ok) throw new Error(reset.message);
    const { secret, url } = reset.data as { secret: string; url: string };
    expect(url).toBe(`https://bot.test/control#k=${secret}`);
    expect((await c.view()).ok).toBe(false); // the old secret is dead
    expect((await t.control().view()).ok).toBe(true);
  });

  test("a bot's own actions: arguments checked, roles applied, failures contained", async () => {
    t.install();
    const c = t.control();
    expect(await c.run("shout", { words: "hey" })).toMatchObject({ ok: true, message: "Shouted." });
    expect(t.take()).toEqual(["HEY"]);
    expect(await c.run("shout", {})).toMatchObject({ ok: false, code: "bad_arguments" });
    expect(await c.run("nope")).toMatchObject({ ok: false, code: "not_found" });

    // In process, as a Discord bot running alongside would: its own idea of who's acting.
    const mod = { role: "mod" as const, name: "m", via: "discord" };
    expect(await t.bot.rt.control.run(t.CHANNEL, mod, "peek")).toMatchObject({ ok: true, data: { n: 1 } });
    expect(await t.bot.rt.control.run(t.CHANNEL, mod, "pause")).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await t.bot.rt.control.run("not-installed", { role: "streamer", via: "discord" }, "view")).toMatchObject({ ok: false, code: "not_found" });
    expect(t.bot.rt.control.actions().find((a) => a.id === "peek")).toMatchObject({ who: "mods", readOnly: true, builtIn: false });
  });

  test("in chat: the streamer runs any action, mods only theirs, viewers none; replies go out even while paused", async () => {
    t.install();
    t.chat("bob", "!echo pause");
    t.chat("mod1", "!echo pause", { badges: ["mod"] });
    expect(t.take()).toEqual([]);
    expect(t.bot.rt.store.channels.get(t.CHANNEL).paused).toBe(false);

    t.chat("Host", "!echo pause", { badges: ["streamer"] });
    await tick();
    expect(t.take()).toEqual(["🔊 Paused."]);
    t.chat("bob", "!echo say hi");
    expect(t.take()).toEqual([]);
    t.chat("Host", "!echo resume", { badges: ["streamer"] });
    await tick();
    expect(t.take()).toEqual(["🔊 Resumed."]);

    t.chat("Host", "!echo set loud on", { badges: ["streamer"] });
    t.chat("Host", "!echo set say_cooldown 5", { badges: ["streamer"] });
    t.chat("Host", "!echo set cooldown:say 30", { badges: ["streamer"] });
    await tick();
    expect((t.bot.rt.settingsFor(t.CHANNEL) as Record<string, unknown>)["cooldown:say"]).toBe(30);
    expect((t.bot.rt.settingsFor(t.CHANNEL) as Record<string, unknown>).loud).toBe(true);
    expect(t.take()).toEqual(["🔊 Saved.", "🔊 There's no setting \"say_cooldown\".", "🔊 Saved."]);

    t.chat("Host", "!echo block @Troll", { badges: ["streamer"] });
    await tick();
    expect(t.take()).toEqual(["🔊 Blocked Troll."]);
    expect(t.bot.rt.store.blocks.has(t.CHANNEL, "troll")).toBe(true);

    t.chat("mod1", "!echo peek", { badges: ["mod"] });
    await tick();
    expect(t.take()).toEqual(["🔊 peeked"]);
  });

  test("bot routes and health", async () => {
    t.tip("bob", 5);
    expect(await (await t.bot.app.handle(new Request("http://bot.test/api/tips"))).json()).toEqual(["bob:5"]);
    expect(await (await t.bot.app.handle(new Request("http://bot.test/health"))).json()).toMatchObject({ ok: true, bot: "echo" });
  });
  test("/health carries a build id that stays the same while the bot runs (overlays reload when it changes)", async () => {
    const get = async () => (await (await t.bot.app.handle(new Request("http://bot.test/health"))).json()) as { build: unknown };
    const a = await get();
    expect(typeof a.build).toBe("string");
    expect((await get()).build).toBe(a.build);
  });
});

describe("event hooks", () => {
  test("onChat, onPresence and onStreamEvent reach the bot; bots and blocked viewers don't count", () => {
    const seen: string[] = [];
    const b = testBot((opts) =>
      createBot(
        {
          info: { name: "Hooks", slug: "hooks", emoji: "🪝", operatorName: "T", contactEmail: "" },
          scopes: [],
          ...minimalCommands,
          onChat: (_c, chat) => seen.push(`chat:${chat.username}`),
          onPresence: (_c, p) => seen.push(`${p.joined ? "in" : "out"}:${p.username}`),
          onStreamEvent: (_c, ev) => seen.push(`${ev.type}:${ev.username ?? "-"}`),
          onBotChat: (_c, chat) => seen.push(`bot:${chat.username}`),
        },
        opts,
      ),
    );
    b.chat("bob", "hello");
    b.chat("somebot", "beep", { badges: ["bot"] });
    b.bot.rt.store.blocks.add(b.CHANNEL, "troll");
    b.chat("troll", "spam");
    b.presence("amy");
    b.presence("amy", false);
    b.streamEvent("followed", { who: "cy" }, { id: "f1" });
    b.streamEvent("followed", { who: "cy" }, { id: "f1" }); // duplicate
    b.streamEvent("stream_started");
    expect(seen).toEqual(["chat:bob", "bot:somebot", "in:amy", "out:amy", "followed:cy", "stream_started:-"]);
  });
});

describe("chat parsing", () => {
  test("chat carries the channel owner's name when Joystick sends it", () => {
    const chat = parseChat({ type: "new_message", channel_id: "c", data: { author: { username: "amy", badges: [] }, streamer: { username: "HostName" }, text: "hi" } });
    expect(chat?.streamer).toBe("HostName");
    // The streamer badge alone names nobody: with no streamer on the message, there is no owner to report.
    const badge = parseChat({ type: "new_message", channel_id: "c", data: { author: { username: "Owner", badges: ["streamer"] }, text: "hi" } });
    expect(badge?.streamer).toBeUndefined();
    expect(badge?.roles.streamer).toBe(false);
    const none = parseChat({ type: "new_message", channel_id: "c", data: { author: { username: "amy", badges: [] }, text: "hi" } });
    expect(none?.streamer).toBeUndefined();
  });
  test("reads roles from the badge object Joystick's v2 chat events send (the documented example)", () => {
    const ev = (username: string, badges: Record<string, boolean>, streamer = "TheStreamer") => ({
      v: 2, type: "new_message", id: "x", channel_id: "c", occurred_at: "2026-07-24T06:59:45Z", text: "hello chat",
      data: { author: { username, nickname: null, color: null, badges }, streamer: { username: streamer }, subscription: null, text: "hello chat", visibility: "public", highlight: false, emotes: [], mentions: [] },
    });
    const off = { bot: false, new: false, streamer: false, staff: false, mod: false, subscriber: false, host: false };
    expect(parseChat(ev("someviewer", { ...off, subscriber: true }))?.roles).toEqual({ streamer: false, mod: false, subscriber: true, bot: false });
    expect(parseChat(ev("TheStreamer", { ...off, streamer: true }))?.roles).toEqual({ streamer: true, mod: true, subscriber: false, bot: false });
    expect(parseChat(ev("amod", { ...off, mod: true }))?.roles).toEqual({ streamer: false, mod: true, subscriber: false, bot: false });
    expect(parseChat(ev("somebot", { ...off, bot: true }))?.roles.bot).toBe(true);
    // The owner is the streamer even if the streamer flag is missing.
    expect(parseChat(ev("TheStreamer", off))?.roles.streamer).toBe(true);
    // And the flag alone doesn't make an owner: a streamer chatting in someone else's channel carries it too.
    expect(parseChat(ev("AnotherStreamer", { ...off, streamer: true }))?.roles).toEqual({ streamer: false, mod: false, subscriber: false, bot: false });
  });
});

describe("text settings", () => {
  function makeText(opts: BotOptions) {
    return createBot(
      {
        info: { name: "Text", slug: "text", emoji: "📝", operatorName: "T", contactEmail: "" },
        scopes: [],
        settings: {
          greeting: { type: "text", label: "Greeting", default: "Hi {user}!", maxLength: 20, pattern: ".*\\{user\\}.*", patternHelp: "include {user}" },
        },
        ...minimalCommands,
        control: { web: true },
      },
      opts,
    );
  }

  test("saved as one clean line; links and pattern misses are refused with a message", async () => {
    const b = testBot(makeText);
    b.install();
    const c = b.control();
    const values = async () => ((await c.view()) as any).data.values;
    const set = (v: unknown) => c.run("settings.set", { values: { greeting: v } });
    expect((await values()).greeting).toBe("Hi {user}!");

    const ok = await set("  Yo\n {user}\u200b   welcome to the party");
    expect((ok as any).data.values.greeting).toBe("Yo {user} welcome to");

    expect(await set("{user} see x.com")).toEqual({ ok: false, message: "Greeting: links aren't allowed.", code: "bad_arguments" });
    expect(await set("hello")).toMatchObject({ message: "Greeting: include {user}." });
    expect((await values()).greeting).toBe("Yo {user} welcome to");

    // A bad stored value falls back to the default.
    b.bot.rt.store.channels.setValues(b.CHANNEL, { greeting: "www.spam.example" });
    expect(b.bot.rt.settingsFor(b.CHANNEL).greeting).toBe("Hi {user}!");
  });
});

describe("colour settings", () => {
  const makeColor = (accent = "#ff3d8b") => (opts: BotOptions) =>
    createBot(
      {
        info: { name: "Color", slug: "color", emoji: "🎨", operatorName: "T", contactEmail: "" },
        scopes: [],
        settings: { accent: { type: "color", label: "Accent", default: accent } },
        ...minimalCommands,
        control: { web: true },
      },
      opts,
    );

  test("saved as lower-case #rrggbb; anything else is refused with a message", async () => {
    const b = testBot(makeColor());
    b.install();
    const c = b.control();
    const values = async () => ((await c.view()) as any).data.values;
    const set = (values: Record<string, unknown>) => c.run("settings.set", { values });
    expect((await values()).accent).toBe("#ff3d8b");
    expect(((await set({ accent: " #00AAff " })) as any).data.values.accent).toBe("#00aaff");
    for (const bad of ["red", "#abc", "#00aaff80", "#gg0000", "", "url(x)", 5, true]) {
      const r = await set({ accent: bad });
      expect([bad, r] as unknown[]).toEqual([bad, { ok: false, message: "Accent: pick a colour (like #ff3d8b).", code: "bad_arguments" }]);
    }
    expect((await values()).accent).toBe("#00aaff");
    // Saving other settings leaves it alone.
    expect(((await set({ channelCommandsPerMinute: 30 })) as any).data.values.accent).toBe("#00aaff");
    // A bad stored value falls back to the default.
    b.bot.rt.store.channels.setValues(b.CHANNEL, { accent: "javascript:alert(1)" });
    expect(b.bot.rt.settingsFor(b.CHANNEL).accent).toBe("#ff3d8b");
  });

  test("a default that isn't lower-case #rrggbb stops the bot at startup", () => {
    for (const bad of ["#FF3D8B", "pink", "#f3b", null as unknown as string]) expect(() => testBot(makeColor(bad))).toThrow(/needs a default like "#ff3d8b"/);
  });
});

describe("live status", () => {
  const jwt = (channel_id: string) => `x.${Buffer.from(JSON.stringify({ channel_id })).toString("base64url")}.y`;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

  test("unknown until Joystick says; stream start and end events set it at once", () => {
    const tb = testBot(makeEcho);
    expect(tb.bot.rt.liveNow("ch1")).toBeNull();
    tb.bot.handleEvent({ v: 2, type: "stream_started", id: "s1", channel_id: "ch1", data: {} });
    expect(tb.bot.rt.liveNow("ch1")).toBe(true);
    expect(tb.bot.rt.liveNow("ch2")).toBeNull();
    tb.bot.handleEvent({ v: 2, type: "stream_ending", id: "s2", channel_id: "ch1", data: {} });
    expect(tb.bot.rt.liveNow("ch1")).toBe(false);
    tb.bot.handleEvent({ v: 2, type: "followed", id: "f1", channel_id: "ch1", data: {} });
    expect(tb.bot.rt.liveNow("ch1")).toBe(false);
  });

  // Joystick's real names and fields, as real stream events carried them.
  test("Joystick's own names: started, then stream_ending and ended", () => {
    const tb = testBot(makeEcho);
    tb.bot.handleEvent({ v: 2, type: "started", id: "s1", channel_id: "ch1", text: "Host started", data: { who: "Host" } });
    expect(tb.bot.rt.liveNow("ch1")).toBe(true);
    tb.bot.handleEvent({ v: 2, type: "viewer_count_updated", id: "v1", channel_id: "ch1", text: "", data: { number_of_viewers: 3 } });
    expect(tb.bot.rt.liveNow("ch1")).toBe(true);
    tb.bot.handleEvent({ v: 2, type: "stream_ending", id: "s2", channel_id: "ch1", text: "Host is ending", data: { who: "Host" } });
    expect(tb.bot.rt.liveNow("ch1")).toBe(false);
    tb.bot.handleEvent({ v: 2, type: "ended", id: "s3", channel_id: "ch1", text: "Host ended", data: { who: "Host" } });
    expect(tb.bot.rt.liveNow("ch1")).toBe(false);
  });

  test("isStreamStart / isStreamEnd: Joystick's names exactly, and nothing that merely sounds like them", () => {
    for (const s of ["started", "STARTED", "stream_started"]) expect([s, isStreamStart(s), isStreamEnd(s)]).toEqual([s, true, false]);
    for (const s of ["stream_ending", "ended", "stream_ended"]) expect([s, isStreamStart(s), isStreamEnd(s)]).toEqual([s, false, true]);
    // Names with "stream", "live", "start", "end" or "over" in them say nothing about the channel being live.
    for (const s of [
      "followed", "follower_count_updated", "viewer_count_updated", "enter_stream", "leave_stream", "subscribed", "goal_started", "restarted",
      "dropin_stream", "stream_settings_overridden", "stream_delivery_updated", "livestream_ended", "livestream_started", "went_live", "went_offline",
    ])
      expect([s, isStreamStart(s), isStreamEnd(s)]).toEqual([s, false, false]);
  });

  test("reads Joystick's stream status (GET /me/stream); a failed check makes it unknown, not a guess", async () => {
    let answer: Response = json({ channel_id: "ch1", live: true });
    const urls: string[] = [];
    const tb = testBot((o) => makeEcho({ ...o, fetch: async (url: string) => (urls.push(url), answer.clone()) }));
    tb.bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
    await tb.bot.checkLive("ch1");
    expect(urls).toEqual(["https://api.joystick.tv/api/v1/me/stream"]);
    expect(tb.bot.rt.liveNow("ch1")).toBe(true);
    answer = json({ channel_id: "ch1", live: false });
    await tb.bot.checkLive("ch1");
    expect(tb.bot.rt.liveNow("ch1")).toBe(false);
    answer = new Response("nope", { status: 500 });
    await tb.bot.checkLive("ch1");
    expect(tb.bot.rt.liveNow("ch1")).toBeNull();
  });
});

describe("joystickApi", () => {
  const jwt = (channel_id: string, n: number) => `x.${Buffer.from(JSON.stringify({ channel_id, n })).toString("base64url")}.y`;
  type Call = { url: string; method: string; auth: string | null; body: string | null };

  function setup(respond: (c: Call, n: number) => Response) {
    const calls: Call[] = [];
    const fake = async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const c = { url, method: init?.method ?? "GET", auth: h.get("authorization"), body: typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : null };
      calls.push(c);
      return respond(c, calls.length);
    };
    const tb = testBot((o) => makeEcho({ ...o, fetch: fake }));
    return { tb, calls };
  }
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

  test("calls /api/v1 with the channel's bearer token and parses JSON", async () => {
    const { tb, calls } = setup(() => json({ data: [{ id: 1 }] }));
    tb.bot.rt.store.installs.save({ accessToken: jwt("ch1", 1), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
    const r = await tb.bot.rt.joystickApi("ch1", "PUT", "/tip-menus/5/items/7", { amount: 35 });
    expect(r).toEqual({ data: [{ id: 1 }] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.joystick.tv/api/v1/tip-menus/5/items/7");
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.auth).toBe(`Bearer ${jwt("ch1", 1)}`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ amount: 35 });
  });

  test("refreshes an expiring token first, and stores the new one", async () => {
    const { tb, calls } = setup((c) =>
      c.url.endsWith("/api/oauth/token") ? json({ access_token: jwt("ch1", 2), refresh_token: "r2", expires_in: 3600 }) : json([]),
    );
    const install = tb.bot.rt.store.installs.save({ accessToken: jwt("ch1", 1), refreshToken: "r1", expiresAt: Date.now() + 1000 });
    await Promise.all([tb.bot.rt.joystickApi("ch1", "GET", "/tip-menus"), tb.bot.rt.joystickApi("ch1", "GET", "/tip-menus")]);
    expect(calls.filter((c) => c.url.endsWith("/oauth/token"))).toHaveLength(1); // one refresh for both calls
    expect(calls.filter((c) => c.url.includes("/tip-menus")).every((c) => c.auth === `Bearer ${jwt("ch1", 2)}`)).toBe(true);
    expect(tb.bot.rt.store.installs.byChannel("ch1")).toMatchObject({ id: install.id, refreshToken: "r2" });
  });

  test("retries once with a refreshed token after a 401", async () => {
    const { tb, calls } = setup((c) =>
      c.url.endsWith("/api/oauth/token")
        ? json({ access_token: jwt("ch1", 2), refresh_token: "r2", expires_in: 3600 })
        : c.auth === `Bearer ${jwt("ch1", 1)}` ? new Response("expired", { status: 401 }) : json({ ok: true }),
    );
    tb.bot.rt.store.installs.save({ accessToken: jwt("ch1", 1), refreshToken: "r1", expiresAt: Date.now() + 30 * 86_400_000 });
    expect(await tb.bot.rt.joystickApi("ch1", "GET", "/tip-menus/3")).toEqual({ ok: true });
    expect(calls.map((c) => c.url.replace("https://api.joystick.tv", ""))).toEqual(["/api/v1/tip-menus/3", "/api/oauth/token", "/api/v1/tip-menus/3"]);
  });

  test("errors carry the status; unknown channels and full URLs are refused", async () => {
    const { tb, calls } = setup(() => new Response("nope", { status: 422 }));
    tb.bot.rt.store.installs.save({ accessToken: jwt("ch1", 1), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
    const err = await tb.bot.rt.joystickApi("ch1", "GET", "/tip-menus").catch((e) => e);
    expect(err).toBeInstanceOf(JoystickApiError);
    expect(err.status).toBe(422);
    expect((await tb.bot.rt.joystickApi("nobody", "GET", "/tip-menus").catch((e) => e)).status).toBe(0);
    expect((await tb.bot.rt.joystickApi("ch1", "GET", "https://evil.example/steal").catch((e) => e)).status).toBe(0);
    expect((await tb.bot.rt.joystickApi("ch1", "GET", "//evil.example/steal").catch((e) => e)).status).toBe(0);
    expect(calls).toHaveLength(1);
  });
});

describe("hardening", () => {
  test("a malformed address is a 404, not a crash", async () => {
    expect((await t.bot.app.handle(new Request("http://bot.test/%E0%A4%A"))).status).toBe(404);
  });
  test("chat without a channel id is ignored", () => {
    t.bot.handleEvent({ type: "new_message", data: { author: { username: "bob" }, text: "!echo hi" } });
    expect(t.take()).toEqual([]);
    expect(t.bot.rt.store.channels.find("undefined")).toBeUndefined();
  });
  test("install state and uninstall", () => {
    expect(t.bot.rt.isInstalled("ch1")).toBe(false);
    t.install();
    expect(t.bot.rt.isInstalled("ch1")).toBe(true);
    t.bot.revoke("ch1");
    expect(t.bot.rt.isInstalled("ch1")).toBe(false);
  });
  test("pages are rate limited too, built assets aren't", async () => {
    const tb = testBot(makeEcho, { config: { apiRequestsPerMinute: 2 } });
    const get = (p: string) => tb.bot.app.handle(new Request(`http://bot.test${p}`, { headers: { "x-forwarded-for": "9.9.9.9" } }));
    for (let i = 0; i < 2; i++) await get("/some-page");
    expect((await get("/some-page")).status).toBe(429);
    expect((await get("/_astro/app.js")).status).not.toBe(429);
  });
});

test("mods skip cooldowns but can't flood: 20 uses of a command per minute each", () => {
  for (let i = 0; i < 25; i++) t.chat("ModSam", "!echo say hi", { badges: ["mod"] });
  expect(t.take()).toHaveLength(20);
  t.advance(60);
  t.chat("ModSam", "!echo say hi", { badges: ["mod"] });
  expect(t.take()).toHaveLength(1);
});

test("the control API takes the secret from a header, so it never has to be in a URL, and is never cached", async () => {
  t.install();
  const get = (headers: Record<string, string> = {}) => t.bot.app.handle(new Request("http://bot.test/api/control", { headers }));
  const ok = await get({ "x-control-secret": t.secret() });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect((await get({ "x-control-secret": "wrong" })).status).toBe(404);
  expect((await get()).status).toBe(404);
  const post = await t.bot.app.handle(new Request("http://bot.test/api/control/actions/pause", { method: "POST", headers: { "x-control-secret": t.secret(), "content-type": "application/json" }, body: "{}" }));
  expect(post.status).toBe(200);
  expect(post.headers.get("cache-control")).toBe("no-store");
});

test("the web path, header and page are the bot's to choose", async () => {
  const b = testBot((opts) =>
    createBot(
      { info: { name: "W", slug: "w", emoji: "🌐", operatorName: "", contactEmail: "" }, scopes: [], ...minimalCommands, control: { web: { path: "/x/ctl", header: "x-key", page: "/manage" } } },
      opts,
    ),
  );
  b.install();
  expect((await b.control(b.CHANNEL, { path: "/x/ctl", header: "x-key" }).view()).ok).toBe(true);
  expect((await b.control().view()).ok).toBe(false);
  expect(b.bot.rt.control.link(b.CHANNEL)).toBe(`https://bot.test/manage#k=${b.secret()}`);
});

describe("hardening, round 3", () => {
  test("an uninstall kills the old control link", () => {
    const old = t.secret();
    t.install();
    t.bot.revoke("ch1");
    expect(t.bot.rt.store.channels.bySecret(old)).toBeUndefined();
  });
  test("asset-looking paths outside real asset locations are still rate limited", async () => {
    const tb = testBot(makeEcho, { config: { apiRequestsPerMinute: 2 } });
    const get = (p: string) => tb.bot.app.handle(new Request(`http://localhost${p}`, { headers: { "x-forwarded-for": "8.8.8.8" } }));
    for (let i = 0; i < 2; i++) await get(`/api/control/guess${i}.js`);
    expect((await get("/api/control/guess9.js")).status).toBe(429);
    expect((await get("/favicon.svg")).status).not.toBe(429);
  });
  test("a null byte in the path is a plain 404, with no internal details", async () => {
    const r = await t.bot.app.handle(new Request("http://localhost/%00"));
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("/");
  });
});

describe("control link, round 5", () => {
  test("a blocked mod never gets the link, even when mods are allowed", async () => {
    t.bot.rt.store.channels.setScope(t.CHANNEL, "chat:read chat:write chat:whisper:write");
    t.install();
    await t.control().run("settings.set", { values: { modsGetControlLink: true } });
    t.bot.rt.store.blocks.add(t.CHANNEL, "badmod");
    t.chat("badmod", "!echo control", { badges: ["mod"] });
    expect(t.sent.filter((m) => m.kind === "whisper")).toEqual([]);
  });
  test("the control-page hint still goes out while paused", () => {
    t.install();
    t.bot.rt.store.channels.setPaused(t.CHANNEL, true);
    t.chat("Host", "!echo control", { badges: ["streamer"] });
    expect(t.take().at(-1)).toContain("Bot Marketplace");
  });
});

test("an unknown control link answers in JSON, so pages can tell it from a proxy's 404", async () => {
  const r = await t.bot.app.handle(new Request("http://localhost/api/control", { headers: { "x-control-secret": "nope" } }));
  expect(r.status).toBe(404);
  expect(await r.json()).toEqual({ ok: false, message: "Unknown control link.", code: "not_found" });
});
