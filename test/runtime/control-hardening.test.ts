// Control under bad input and bad luck: a value of the wrong kind is refused (never quietly swapped for the default),
// an action never rejects whatever fails underneath it, and every text it answers with is the bot's to replace.
import { expect, test } from "bun:test";
import { action, createBot, createControlClient, number, settingsError, wordCommands, type BotOptions } from "../../src";
import { minimalCommands, testBot } from "../../src/testing/test-bot";

const settings = {
  greeting: { type: "text", label: "Greeting", default: "Hi {user}!", maxLength: 40, pattern: ".*\\{user\\}.*", patternHelp: "include {user}" },
  rows: { type: "number", label: "Rows", default: 5, min: 1, max: 10 },
  loud: { type: "boolean", label: "Loud", default: false },
  look: { type: "select", label: "Look", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
  accent: { type: "color", label: "Accent", default: "#ff3d8b" },
} as const;

const make = (extra: Record<string, unknown> = {}) => (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Hard", slug: "hardctl", emoji: "🧱", operatorName: "Test", contactEmail: "" },
      scopes: [],
      settings,
      commands: wordCommands("hard", { "": { what: "s", reply: "chat" } }, { bareId: "status" }),
      handlers: { status: () => {} },
      control: { web: true, chat: { trigger: "!hard" }, actions: { bump: action({ what: "Adds", args: [number("by")], run: (_c, { by }) => ({ ok: true, message: `${by}` }) }) } },
      ...extra,
    },
    { ...opts, logSink: () => {} },
  );

test("a setting value of the wrong kind is refused with a message, and nothing is saved", async () => {
  const t = testBot(make());
  t.install();
  const c = t.control();
  const set = (values: Record<string, unknown>) => c.run("settings.set", { values });
  expect((await set({ greeting: "Yo {user}", rows: 7, loud: true, look: "b", accent: "#00aaff" })).ok).toBe(true);
  const before = t.bot.rt.settingsFor(t.CHANNEL);
  const cases: [Record<string, unknown>, string][] = [
    [{ greeting: 5 }, "Greeting: enter some text."],
    [{ greeting: true }, "Greeting: enter some text."],
    [{ greeting: ["Yo {user}"] }, "Greeting: enter some text."],
    [{ greeting: "   " }, "Greeting: can't be empty."],
    [{ greeting: "hello" }, "Greeting: include {user}."],
    [{ greeting: "{user} x.com" }, "Greeting: links aren't allowed."],
    [{ rows: "lots" }, "Rows: enter a number."],
    [{ rows: "" }, "Rows: enter a number."],
    [{ rows: true }, "Rows: enter a number."],
    [{ rows: null }, "Rows: enter a number."],
    [{ loud: "maybe" }, "Loud: on or off."],
    [{ loud: 1 }, "Loud: on or off."],
    [{ look: "c" }, "Look: pick one of its options."],
    [{ look: 3 }, "Look: pick one of its options."],
    [{ accent: "red" }, "Accent: pick a colour (like #ff3d8b)."],
    // One bad value refuses the whole save: the good one next to it isn't half-applied.
    [{ rows: 3, loud: "maybe" }, "Loud: on or off."],
  ];
  for (const [values, message] of cases) expect([values, await set(values)]).toEqual([values, { ok: false, message, code: "bad_arguments" }]);
  expect(t.bot.rt.settingsFor(t.CHANNEL)).toEqual(before);
  // Still fine: numbers and switches as text (chat, or a client that only has text), and a number past its range.
  expect(((await set({ rows: "8", loud: "false" })) as any).data.values).toMatchObject({ rows: 8, loud: false });
  expect(((await set({ rows: 99 })) as any).data.values.rows).toBe(10);
});

test("settingsError leaves settings that weren't submitted alone", () => {
  expect(settingsError(settings, {})).toBeNull();
  expect(settingsError(settings, { rows: 3 })).toBeNull();
  expect(settingsError(settings, { rows: "x" }, { ...({} as any), number: ({ label }: { label: string }) => `${label}: un número.` })).toBe("Rows: un número.");
});

test("an action never rejects, whatever fails under it: it answers `failed` and the failure is reported", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const errors: string[] = [];
  const t = testBot(make({ onError: (_e: unknown, c: { where: string }) => void errors.push(c.where) }));
  t.install();
  const installs = t.bot.rt.store.installs as any;
  const real = installs.byChannel;
  installs.byChannel = () => {
    throw new Error("database is locked");
  };
  // In process, over the web, and from chat: the same answer, and nothing left unhandled.
  expect(await t.bot.rt.control.run(t.CHANNEL, { role: "streamer", via: "test" }, "pause")).toEqual({ ok: false, message: "That didn't work. Try again in a moment.", code: "failed" });
  const web = await t.bot.app.handle(new Request("http://localhost/api/control/actions/pause", { method: "POST", headers: { "x-control-secret": t.secret(), "content-type": "application/json" }, body: "{}" }));
  expect([web.status, await web.json()]).toEqual([500, { ok: false, message: "That didn't work. Try again in a moment.", code: "failed" }]);
  t.chat("Host", "!hard pause");
  await t.flush();
  installs.byChannel = real;
  await t.flush();
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
  expect(errors.filter((w) => w === "control pause").length).toBeGreaterThanOrEqual(3);
  expect(t.bot.rt.store.channels.get(t.CHANNEL).paused).toBe(false);
});

test("every text control and the web server answer with is the bot's to replace", async () => {
  const t = testBot(
    make({
      messages: {
        control: { usage: ({ line }: { line: string }) => `Uso: ${line}` },
        settings: { errors: { number: ({ label }: { label: string }) => `${label}: escribe un número.` } },
        web: { tooManyRequests: "Demasiadas peticiones", notFound: "No encontrado" },
      },
    }),
    { config: { apiRequestsPerMinute: 3 } },
  );
  t.install();
  const c = t.control();
  expect(await c.run("bump", {})).toEqual({ ok: false, message: "Uso: bump by", code: "bad_arguments" });
  expect(await c.run("settings.set", { values: { rows: "x" } })).toMatchObject({ ok: false, message: "Rows: escribe un número." });
  const missing = await t.bot.app.handle(new Request("http://localhost/no-such-page"));
  expect([missing.status, await missing.text()]).toEqual([404, "No encontrado"]);
  const flooded = await t.bot.app.handle(new Request("http://localhost/no-such-page"));
  expect([flooded.status, await flooded.text()]).toEqual([429, "Demasiadas peticiones"]);
});

test("the control client's own words (when the bot's answer can't be read) can be replaced too", async () => {
  const via = (res: Response, messages?: { slowDown?: string; failed?: string }) =>
    createControlClient({ secret: "s", baseUrl: "http://localhost", fetch: (async () => res) as unknown as typeof fetch, ...(messages ? { messages } : {}) }).view();
  expect((await via(new Response("Bad Gateway", { status: 502 }))).ok).toBe(false);
  expect(await via(new Response("Bad Gateway", { status: 502 }), { failed: "No funcionó." })).toMatchObject({ ok: false, message: "No funcionó." });
  expect(await via(new Response("slow", { status: 429 }), { slowDown: "Más despacio." })).toMatchObject({ ok: false, message: "Más despacio." });
});

test("a bot with no control still starts and answers its commands (nothing above is required)", () => {
  const t = testBot((opts: BotOptions) => createBot({ info: { name: "N", slug: "noctl", emoji: "n", operatorName: "", contactEmail: "" }, scopes: [], ...minimalCommands }, { ...opts, logSink: () => {} }));
  expect(() => t.chat("bob", "!status")).not.toThrow();
});
