// What the install callback logs when Joystick won't trade the code: a code it refuses is a page opened twice (or a
// stranger's guess), not a fault in the bot; anything else still is.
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

test("the callback opened twice: the install stays, and the refused code is a warning, not an error", async () => {
  let redeemed = false;
  const { t, callback, loud } = make(() => {
    if (redeemed) return json({ error: "invalid_grant" }, 400);
    redeemed = true;
    return json({ access_token: jwt("ch1"), refresh_token: "r1", expires_in: 864000 });
  });
  expect(await callback("SECRET-CODE")).toContain("/installed#c=ch1");
  expect(await callback("SECRET-CODE")).toContain("/installed#error=exchange");

  expect(t.bot.rt.installedChannels()).toEqual(["ch1"]);
  expect(loud()).toHaveLength(1);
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
