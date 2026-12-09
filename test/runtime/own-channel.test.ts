import { expect, test } from "bun:test";
import { ownsEvent } from "../../src/runtime/installs";

// Joystick sends every channel's events to every one of a bot's connections (seen with a bot installed in three
// channels: each connection received all three channels' events), so each connection must keep only its own channel's.
test("a connection handles only its own channel's events", () => {
  const ev = (channel_id?: string) => ({ v: 2, type: "new_message", channel_id });
  expect(ownsEvent("aeef", ev("aeef"))).toBe(true);
  expect(ownsEvent("aeef", ev("806b"))).toBe(false); // another streamer's chat: not this connection's
  expect(ownsEvent(null, ev("806b"))).toBe(true); // channel not known yet (token didn't say): learn it from events
  expect(ownsEvent("aeef", ev(undefined))).toBe(true); // events without a channel (e.g. pings) pass through
});
