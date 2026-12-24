// What the install callback logs when Joystick won't trade the code: a code it refuses is an old one (or a
// stranger's guess), not a fault in the bot; anything else still is. And the same page opened twice.
import { expect, test } from "bun:test";
import { createBot } from "../../src";
import { minimalCommands, testBot } from "../../src/testing";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const jwt = (channel_id: string) => `x.${Buffer.from(JSON.stringify({ channel_id })).toString("base64url")}.y`;

function make(token: () => Response | Promise<Response>) {
  const lines: Record<string, unknown>[] = [];
  const t = testBot((o) =>
    createBot(
      { info: { name: "Door", slug: "door", emoji: "🚪", operatorName: "Test", contactEmail: "" }, scopes: [], ...minimalCommands },
      { ...o, fetch: async (url) => (url.includes("/oauth/token") ? token() : json({ live: false })), logSink: (_level, line) => void lines.push(JSON.parse(line)) },
    ),
  );
  return {
    t,
    callback: async (code: string) => (await t.bot.app.handle(new Request(`http://localhost/callback?code=${code}`))).headers.get("location"),
    loud: () => lines.filter((l) => l.level === "warn" || l.level === "error"),
  };
}

/** Joystick's side of a code: it works once, then it's refused. */
function oneUse(first?: () => Response | Promise<Response>) {
  let asked = 0;
  return {
    asked: () => asked,
    token: () => {
      asked++;
      if (asked === 1 && first) return first();
      if (asked > (first ? 2 : 1)) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: jwt("ch1"), refresh_token: "r1", expires_in: 864000 });
    },
  };
}

test("the callback opened again: it says installed, without the control secret, and asks Joystick once", async () => {
  const joystick = oneUse();
  const { t, callback, loud } = make(joystick.token);
  expect(await callback("SECRET-CODE")).toContain("/installed#c=ch1");
  const again = await callback("SECRET-CODE");
  expect(again).toEndWith("/installed#c=ch1");
  expect(joystick.asked()).toBe(1);
  expect(t.bot.rt.installedChannels()).toEqual(["ch1"]);
  expect(loud()).toEqual([]);
  t.bot.stop();
});

test("the callback opened several times at once: one trade, and every page says installed", async () => {
  const joystick = oneUse();
  const { t, callback, loud } = make(async () => {
    await Bun.sleep(20);
    return joystick.token();
  });
  const pages = await Promise.all([callback("c"), callback("c"), callback("c")]);
  expect(pages.every((p) => p?.includes("/installed#c=ch1"))).toBe(true);
  expect(joystick.asked()).toBe(1);
  expect(loud()).toEqual([]);
  t.bot.stop();
});

test("the first of several pages fails on Joystick's side: another one finishes the install", async () => {
  const joystick = oneUse(() => json({}, 503));
  const { t, callback } = make(async () => {
    await Bun.sleep(20);
    return joystick.token();
  });
  const pages = await Promise.all([callback("c"), callback("c"), callback("c")]);
  expect(pages[0]).toContain("#error=exchange");
  expect(pages.slice(1).every((p) => p?.includes("/installed#c=ch1"))).toBe(true);
  expect(joystick.asked()).toBe(2);
  t.bot.stop();
});

test("a code Joystick refuses (expired or made up) is a warning, not an error", async () => {
  const { t, callback, loud } = make(() => json({ error: "invalid_grant" }, 400));
  expect(await callback("SECRET-CODE")).toContain("/installed#error=exchange");
  expect(await callback("SECRET-CODE")).toContain("/installed#error=exchange");
  expect(loud()).toHaveLength(2);
  expect(loud()[0]).toMatchObject({ level: "warn", event: "install.code_refused", status: 400 });
  expect(JSON.stringify(loud())).not.toContain("SECRET-CODE");
  t.bot.stop();
});

test.each([
  ["the bot's own client secret is wrong", () => json({ error: "invalid_client" }, 401)],
  ["Joystick is down", () => json({}, 503)],
  ["an answer without tokens", () => json({})],
  ["no answer at all", () => Promise.reject(new Error("connection reset"))],
])("%s: the install failed, and that is an error", async (_what, token) => {
  const { t, callback, loud } = make(token);
  expect(await callback("abc")).toContain("/installed#error=exchange");
  expect(loud().map((l) => [l.level, l.event])).toEqual([["error", "install.add_failed"]]);
  t.bot.stop();
});
