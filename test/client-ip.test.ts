// The per-visitor rate limit counts the address `clientIp` returns. Without it, that's whoever opened the connection,
// so a header anyone can send never changes whose limit a request counts against.
import { expect, test } from "bun:test";
import { createBot, type BotDefinition, type BotOptions } from "../src";
import { minimalCommands, testBot } from "../src/testing/test-bot";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;
const makeBot = (clientIp?: BotDefinition<{}>["clientIp"]) => (opts: BotOptions) =>
  createBot(
    {
      info: { name: "Edge", slug: "edge", command: "edge", emoji: "☁️", operatorName: "Test", contactEmail: "" },
      scopes: ["chat:read"],
      migrationsFolder: MIGRATIONS,
      ...minimalCommands,
      clientIp,
    },
    opts,
  );
const hit = (t: ReturnType<typeof testBot>, headers: Record<string, string>) =>
  t.bot.app.handle(new Request("http://localhost/api/control/nope", { headers })).then((r) => r.status);

test("by default a forwarded-for header doesn't buy a fresh rate limit", async () => {
  const t = testBot(makeBot(), { config: { apiRequestsPerMinute: 2 } });
  expect(await hit(t, { "x-forwarded-for": "1.1.1.1" })).not.toBe(429);
  expect(await hit(t, { "x-forwarded-for": "2.2.2.2" })).not.toBe(429);
  expect(await hit(t, { "x-forwarded-for": "3.3.3.3" })).toBe(429);
});

test("a bot behind a proxy names the visitor, and each visitor gets their own limit", async () => {
  const fromProxy = (headers: Headers, socketAddress: string | undefined) => headers.get("x-visitor") ?? socketAddress ?? "?";
  const t = testBot(makeBot(fromProxy), { config: { apiRequestsPerMinute: 2 } });
  for (const visitor of ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"]) expect(await hit(t, { "x-visitor": visitor })).not.toBe(429);
  expect(await hit(t, { "x-visitor": "1.1.1.1" })).not.toBe(429);
  expect(await hit(t, { "x-visitor": "1.1.1.1" })).toBe(429);
});
