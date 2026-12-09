// Tips in Joystick's real shape: a tip-menu purchase logged on 2026-12-08 was
// { type: "tipped", text, data: { who, how_much, tip_menu_item, is_test } }.
import { expect, test } from "bun:test";
import { createBot, parseTip, type KitOptions, type Tip } from "../src";
import { minimalCommands, testBot } from "../src/testing";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;
const tipped = (data: Record<string, unknown>, text = "Kat tipped 50 tokens") => ({ v: 2, type: "tipped", id: "t1", channel_id: "ch1", text, data });

test("a tip-menu purchase: the item's title is the message", () => {
  expect(parseTip(tipped({ who: "Kat", how_much: 50, tip_menu_item: "Hydrate!", is_test: false }))).toEqual({
    eventId: "t1",
    channelId: "ch1",
    username: "Kat",
    amount: 50,
    message: "Hydrate!",
  });
});

test("a blank tip_menu_item doesn't hide a message in another field", () => {
  expect(parseTip(tipped({ who: "Kat", how_much: 50, tip_menu_item: "", message: "dare3", is_test: false }))?.message).toBe("dare3");
  expect(parseTip(tipped({ who: "Kat", how_much: 50, tip_menu_item: "   ", note: " auction 2 ", is_test: false }))?.message).toBe("auction 2");
  expect(parseTip(tipped({ who: "Kat", how_much: 50, tip_menu_item: "", is_test: false }, "Kat tipped 50 tokens: dare4"))?.message).toBe("dare4");
  expect(parseTip(tipped({ who: "Kat", how_much: 50, tip_menu_item: "", is_test: false }))?.message).toBeUndefined();
});

test("is_test marks a dashboard test tip; anything but true is a real one", () => {
  expect(parseTip(tipped({ who: "Host", how_much: 1, tip_menu_item: "Hydrate!", is_test: true }))?.test).toBe(true);
  expect(parseTip(tipped({ who: "Kat", how_much: 1, is_test: false }))).not.toHaveProperty("test");
  expect(parseTip(tipped({ who: "Kat", how_much: 1, is_test: "true" }))).not.toHaveProperty("test");
  expect(parseTip(tipped({ who: "Kat", how_much: 1 }))).not.toHaveProperty("test");
});

function makeTipper(withTestTips: boolean) {
  return (opts: KitOptions) => {
    const real: Tip[] = [];
    const tests: Tip[] = [];
    const bot = createBot(
      {
        info: { name: "Tipper", slug: "tipper", command: "tipper", emoji: "💸", operatorName: "Test", contactEmail: "" },
        scopes: ["chat:read", "chat:write"],
        migrationsFolder: MIGRATIONS,
        ...minimalCommands,
        onTip: (_ctx, tip) => void real.push(tip),
        ...(withTestTips ? { onTestTip: (_ctx: unknown, tip: Tip) => void tests.push(tip) } : {}),
      },
      opts,
    );
    return Object.assign(bot, { real, tests });
  };
}

test("test tips never reach onTip; only onTestTip sees them, once each", () => {
  const t = testBot(makeTipper(true));
  t.tip("Kat", 50, { message: "dare3" });
  t.tip("Host", 100, { test: true, id: "test-1" });
  t.tip("Host", 100, { test: true, id: "test-1" }); // a repeat is still deduplicated
  expect(t.bot.real.map((x) => [x.username, x.amount])).toEqual([["Kat", 50]]);
  expect(t.bot.tests.map((x) => [x.username, x.amount, x.test])).toEqual([["Host", 100, true]]);
});

test("a bot without onTestTip just never hears test tips", () => {
  const t = testBot(makeTipper(false));
  t.tip("Host", 100, { test: true });
  expect(t.bot.real).toEqual([]);
  expect(t.bot.tests).toEqual([]);
});
