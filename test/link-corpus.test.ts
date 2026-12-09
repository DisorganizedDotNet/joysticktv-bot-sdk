// Every link and mention case the adversarial audits raised against the viewer-text cleaner, in both directions, so a
// change that fixes one can't quietly break another. Add to these lists; don't delete from them.
// (Words aren't filtered by the kit: viewer text has already passed Joystick's chat filter before a bot sees it.)
import { describe, expect, test } from "bun:test";
import { hasLink, safeText } from "../src";

const MUST_STRIP_LINK = [
  "https://evil.example/x", "www.scam.net", "scam.gg/claim", "evil.xxx", "evil.de", "evil[.]com", "evil . com", "evil .com",
  "evil。com", "evil(dot)com", "evil dot com", "hxxps://evil.com", "e v i l . c o m", "check evil·com", "evil d0t com",
  "evil.me/x", "linktr.ee/janedoe", "linktr.ee", "goo.gl/abc123", "is.gd/abc", "s.id/abc", "jane.gay/x", "jane.sexy/x",
  "discord dot gg/abc", "t dot me/abc", "twitch dot tv/evil", "evil dot io", "evil dot xyz", "discord .gg/abc", "t .me/abc",
  "onlyfans. com/jane", "onlyfans. Com/jane", "evil. Com/x", "evil,com/me", "go to evil. com now",
  // after ". " a path counts when the ending is lowercase and the path is 5+ characters (so "GG. EU/NA" stays text)
  "discord. gg/abc12", "t. me/janedoe", "linktr. ee/janedoe", "discord.GG/abc", "DISCORD.GG/ABC", "t.ME/jane", "jane.LIVE/x", "evil . NET/x",
];

const MUST_KEEP_TEXT = [
  "Nice stream. Live long", "I went to. Me too", "3.5k tokens", "the U.S.A rocks", "e.g. this", "hi.there", "Mr.Bean",
  "great stream.love it", "polka dot me", "see you at 9 . it was fun", "Great stream.Live long", "Hello.Me too",
  "Good game. GG everyone", "Nice stream. Bet you can't", "Wow. Fans are wild tonight", "Love it. Net positive", "wp,gg",
  "yes,bet", "I code in dot net", "good game.gg everyone", "ok.bet", "Love it.Net positive", "Wow.Fans are wild",
  "on.cam now", "Love you babe. xxx", "Night all. XXX", "omg. Com on", "hey.sexy", "Mr.Sexy", "omg.gay", "gg.gl",
  "Hi im new. they/them btw", "on my way. idk/maybe", "Thanks. ur/my fav", "Night. ttyl/gn", "brb. food/drink run",
  "Good game. GG/WP everyone", "Hi I'm new. it/its", "she/her. it/its pls", "Good game. Win/lose", "GG. EU/NA", "Hi. Me/you",
  "Hi. DE/EN stream", "Good game. gg/wp",
  // after ". " a capitalised word is a new sentence (settled: "discord. GG/abcdefg" in capitals is an accepted miss)
  "Question for chat. Top/bottom?", "Thanks. Online/offline", "Hello from London. UK/Europe here", "Good game. Fun/games",
];

describe("link corpus", () => {
  test.each(MUST_STRIP_LINK)("strips link %p", (t) => {
    const out = safeText(t, 100);
    expect(out).not.toMatch(/evil|scam|linktr|goo\.gl|is\.gd|s\.id|jane|discord|onlyfans|t\s*\.\s*me/i);
  });
  test.each(MUST_KEEP_TEXT)("keeps text %p", (t) => expect(safeText(t, 100)).toBe(t));
  test("a huge single word is cleaned quickly", () => {
    const start = performance.now();
    safeText(`x*${"a".repeat(8000)}`, 100);
    expect(performance.now() - start).toBeLessThan(100);
  });
  test("streamer settings refuse bare word-like domains", () => {
    for (const t of ["mysite.net", "discord.gg", "jane.live", "jane.carrd.co", "join us at evil.com"]) expect(hasLink(t)).toBe(true);
    for (const t of ["Welcome back!", "Thanks for the follow, legend.", "Good game. GG everyone"]) expect(hasLink(t)).toBe(false);
  });
});
