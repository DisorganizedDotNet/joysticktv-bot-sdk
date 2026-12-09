import { describe, expect, test } from "bun:test";
import { asUsername, Cooldowns, hasLink, safeText, streamerText, usernameShaped, ViewerInput, WindowLimiter } from "../../src";

describe("safeText", () => {
  test("passes ordinary text through", () => {
    expect(safeText("  hello   there  ")).toBe("hello there");
  });
  test("removes links in many forms", () => {
    expect(safeText("go to https://evil.example/x now")).toBe("go to now");
    expect(safeText("visit www.scam.net")).toBe("visit");
    expect(safeText("free tokens at scam.gg/claim")).toBe("free tokens at");
  });
  test("removes @mentions", () => {
    expect(safeText("hi @everyone and @Mod_1")).toBe("hi and");
  });
  test("strips invisible and control characters and line breaks", () => {
    expect(safeText("a\u200bb\nc\u202ed\u0000e")).toBe("ab c d e");
  });
  test("catches disguised links", () => {
    for (const t of ["evil.cam/me", "evil.xxx", "evil.de", "evil[.]com", "evil . com", "evil .com", "evil\u3002com", "evil(dot)com", "evil dot com", "hxxps://evil.com", "e v i l . c o m"])
      expect(safeText(t)).toBe("");
  });
  test("keeps ordinary sentences that only look link-ish", () => {
    for (const t of ["Nice stream. Live long", "I went to. Me too", "3.5k tokens", "the U.S.A rocks", "e.g. this", "hi.there", "Mr.Bean", "great stream.love it", "polka dot me", "see you at 9 . it was fun", "Phuket trip"])
      expect(safeText(t)).toBe(t);
  });
  test("keeps spaced-out letters that aren't a link", () => {
    for (const t of ["a b c d e", "g g w p", "r u ok", "see you at 9", "phone call", "b i g g e r"]) expect(safeText(t)).toBe(t);
  });
  test("normalizes look-alike characters before checking", () => {
    expect(safeText("\uff48\uff45\uff4c\uff4c\uff4f")).toBe("hello");
  });
  test("words aren't filtered: Joystick's chat filter (core list plus the streamer's words) already ran", () => {
    for (const t of ["Scunthorpe", "shiitake", "Dickson", "cocktail", "this sucks"]) expect(safeText(t)).toBe(t);
    expect(asUsername("cool_guy")).toBe("cool_guy");
  });
  test("round 5: sexy usernames, more link forms, word-like TLDs", () => {
    for (const t of ["sexy_jane", "Sexy_Lexi", "hot_sexy", "x_sexy_x"]) expect(asUsername(t)).toBe(t);
    expect(safeText("so sexy")).toBe("so sexy");
    for (const t of ["onlyfans. com/jane", "evil,com/me", "go to evil. com now"]) expect(safeText(t)).not.toMatch(/evil|onlyfans/);
    for (const t of ["good game.gg everyone", "ok.bet", "Love it.Net positive", "Wow.Fans are wild", "on.cam now"]) expect(safeText(t, 100)).toBe(t);
  });
  test("round 6: any ending with a path is a link, spaced/dot forms with a path, no false positives on sign-offs", () => {
    for (const t of ["linktr.ee/janedoe", "goo.gl/abc123", "is.gd/abc", "s.id/abc", "jane.gay/x", "jane.sexy/x", "linktr.ee", "discord dot gg/abc", "t dot me/abc", "twitch dot tv/evil", "evil dot io", "evil dot xyz", "discord .gg/abc", "t .me/abc"])
      expect(safeText(t)).toBe("");
    for (const t of ["Love you babe. xxx", "Night all. XXX", "omg. Com on", "I was (um) busy", "(umm) no", "!analysis"]) expect(safeText(t, 100)).toBe(t);
  });
  test("round 7: capitalised .Com/path, '. gg/x'; fewer chat false positives", () => {
    for (const t of ["I was (um) busy", "(umm) no", "!analysis", "!analyze"]) expect(safeText(t, 100)).toBe(t);
    for (const t of ["onlyfans. Com/jane", "evil. Com/x", "discord. gg/abc12", "t. me/janedoe", "linktr. ee/janedoe"]) expect(safeText(t)).not.toMatch(/onlyfans|evil|discord|t\. me|linktr/);
    for (const t of ["hey.sexy", "Mr.Sexy", "omg.gay", "gg.gl", "omg. Com on", "Love you babe. xxx"])
      expect(safeText(t, 100)).toBe(t);
  });
  test("streamer text settings refuse bare word-like domains too", () => {
    for (const t of ["mysite.net", "discord.gg", "jane.live", "jane.carrd.co", "join us at evil.com"]) expect(hasLink(t)).toBe(true);
    for (const t of ["Welcome back!", "Thanks for the follow, legend.", "Good game. GG everyone"]) expect(hasLink(t)).toBe(false);
  });
  test("streamerText keeps words as typed but strips links and mentions", () => {
    expect(streamerText("Shiitake Cookoff")).toBe("Shiitake Cookoff");
    expect(streamerText("Dickson's big win")).toBe("Dickson's big win");
    expect(streamerText("go to evil.com @everyone now")).toBe("go to now");
    expect(streamerText("Live on jane.live and discord.gg")).toBe("Live on and");
  });
  test("more disguised links, and word-like endings without a path stay text", () => {
    for (const t of ["check evil\u00b7com", "evil d0t com", "evil . com", "evil .com"]) expect(safeText(t)).not.toMatch(/evil/);
    // Ordinary sentences with a full stop (or comma) before a word that's also a TLD stay as they are.
    for (const t of ["Good game. GG everyone", "Nice stream. Bet you can't", "Wow. Fans are wild tonight", "Love it. Net positive", "wp,gg", "yes,bet", "I code in dot net"])
      expect(safeText(t, 100)).toBe(t);
    expect(safeText("Great stream.Live long")).toBe("Great stream.Live long");
    expect(safeText("Hello.Me too")).toBe("Hello.Me too");
    expect(safeText("evil.me/x")).toBe("");
  });
    test("caps the length", () => {
    const out = safeText("x".repeat(100));
    expect([...out].length).toBe(40);
    expect(out.endsWith("…")).toBe(true);
    expect(safeText("abcdef", 4)).toBe("abc…");
  });
  test("empty after cleaning gives empty string", () => {
    expect(safeText("https://a.com @b")).toBe("");
  });
});

describe("asUsername / ViewerInput", () => {
  test("accepts username-shaped input with or without @", () => {
    expect(asUsername("@Bob_99")).toBe("Bob_99");
    expect(asUsername("alice")).toBe("alice");
  });
  test("usernameShaped and asUsername take any username-shaped name", () => {
    expect(asUsername("Dickson")).toBe("Dickson");
    expect(usernameShaped("fuckface")).toBe("fuckface");
    expect(usernameShaped("bob smith")).toBeNull();
  });
  test("rejects anything else", () => {
    expect(asUsername("bob smith")).toBeNull();
    expect(asUsername("x")).toBeNull();
    expect(asUsername("<script>")).toBeNull();
    expect(asUsername("https://a.com")).toBeNull();
  });
  test("stringifying viewer input gives the safe version", () => {
    const v = new ViewerInput("@everyone");
    expect(`${v}`).toBe("");
    expect(v.raw).toBe("@everyone");
    expect(v.username()).toBe("everyone");
  });
});

describe("limits", () => {
  test("cooldowns block until the time passes", () => {
    let now = 0;
    const c = new Cooldowns({ now: () => now });
    expect(c.hit("k", 10)).toBe(false);
    expect(c.hit("k", 10)).toBe(true);
    now += 9_999;
    expect(c.hit("k", 10)).toBe(true);
    now += 1;
    expect(c.hit("k", 10)).toBe(false);
    expect(c.hit("other", 10)).toBe(false);
    expect(c.hit("k", 0)).toBe(false);
  });
  test("window limiter forgets finished windows when pruned", () => {
    let now = 0;
    const w = new WindowLimiter(60_000, { now: () => now });
    w.allow("1.2.3.4", 5);
    expect(w.size).toBe(1);
    now += 60_000;
    w.prune();
    expect(w.size).toBe(0);
  });
  test("window limiter allows max per window", () => {
    let now = 0;
    const w = new WindowLimiter(60_000, { now: () => now });
    for (let i = 0; i < 3; i++) expect(w.allow("ch", 3)).toBe(true);
    expect(w.allow("ch", 3)).toBe(false);
    expect(w.allow("other", 3)).toBe(true);
    now += 60_000;
    expect(w.allow("ch", 3)).toBe(true);
  });
});

import { parseTip } from "../../src";
describe("tip messages", () => {
  test("read from tip_menu_item (Joystick's example bot), other fields, or the text", () => {
    const base = { type: "tipped", channel_id: "c" };
    expect(parseTip({ ...base, data: { who: "a", how_much: 5, tip_menu_item: "dare3" } })?.message).toBe("dare3");
    expect(parseTip({ ...base, data: { who: "a", how_much: 5, message: " #3 go " } })?.message).toBe("#3 go");
    expect(parseTip({ ...base, text: "a tipped 5 tokens: item 4", data: { who: "a", how_much: 5 } })?.message).toBe("item 4");
    expect(parseTip({ ...base, data: { who: "a", how_much: 5, tip_menu_item: null } })?.message).toBeUndefined();
  });
});

import { parsePresence, parseStreamEvent } from "../../src";
describe("presence and stream events", () => {
  test("presence (v2 and legacy)", () => {
    expect(parsePresence({ type: "enter_stream", id: "1", channel_id: "c", data: { username: "Bob" } })).toEqual({ eventId: "1", channelId: "c", username: "Bob", joined: true });
    expect(parsePresence({ type: "leave_stream", channel_id: "c", data: { username: "Bob" } })?.joined).toBe(false);
    expect(parsePresence({ type: "new_message", channel_id: "c", data: {} })).toBeNull();
  });
  test("other stream events", () => {
    expect(parseStreamEvent({ type: "followed", id: "f", channel_id: "c", text: "Ann followed", data: {} })).toMatchObject({ type: "followed", username: "Ann" });
    expect(parseStreamEvent({ type: "subscribed", channel_id: "c", data: { who: "Cy" } })?.username).toBe("Cy");
    expect(parseStreamEvent({ type: "stream_started", channel_id: "c", text: "Stream started", data: {} })).toMatchObject({ type: "stream_started", username: undefined });
    expect(parseStreamEvent({ event: "StreamEvent", type: "StreamEnding", channelId: "c", metadata: "{}" })?.type).toBe("stream_ending");
    expect(parseStreamEvent({ type: "tipped", channel_id: "c", data: {} })).toBeNull();
    expect(parseStreamEvent({ type: "new_message", channel_id: "c", data: {} })).toBeNull();
  });
});

// Joystick drops anything that looks like an HTML tag from chat ("!tip <amount> dare1" showed as "!tip dare1").
test("outgoing chat turns <placeholders> into plain words and leaves lone brackets alone", async () => {
  const { chatSafe } = await import("../../src/runtime/safety/safe-text");
  expect(chatSafe("Chip in with: !tip <amount> dare1")).toBe("Chip in with: !tip amount dare1");
  expect(chatSafe("!auction start <minutes> <starting bid> <item>")).toBe("!auction start minutes starting bid item");
  expect(chatSafe("love you <3 and 2 > 1")).toBe("love you <3 and 2 > 1");
});
