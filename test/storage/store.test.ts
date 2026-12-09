import { expect, test } from "bun:test";
import { tokenChannel } from "../../src/joystick/oauth";
import { openDb } from "../../src/storage/db";
import { createStore } from "../../src/storage/store";

const jwt = (channel_id: string, n = 1) => `x.${Buffer.from(JSON.stringify({ channel_id, n })).toString("base64url")}.y`;

test("rotating tokens only replaces the ones the refresh was made with", () => {
  const store = createStore(openDb(":memory:", {}), { now: () => 1 }, tokenChannel);
  const install = store.installs.save({ accessToken: jwt("ch"), refreshToken: "refresh-1", expiresAt: 10 });
  const next = { accessToken: jwt("ch", 2), refreshToken: "refresh-2", expiresAt: 20 };

  expect(store.installs.rotate(install.id, next, "refresh-1")).toBe(true);
  expect(store.installs.byChannel("ch")!.refreshToken).toBe("refresh-2");

  // The streamer approved the bot again meanwhile (new tokens stored): a refresh made with the older token must not
  // write over them.
  store.installs.save({ accessToken: jwt("ch", 3), refreshToken: "refresh-reinstall", expiresAt: 30 });
  expect(store.installs.rotate(install.id, { accessToken: jwt("ch", 4), refreshToken: "refresh-stale", expiresAt: 40 }, "refresh-2")).toBe(false);
  expect(store.installs.byChannel("ch")!.refreshToken).toBe("refresh-reinstall");
});
