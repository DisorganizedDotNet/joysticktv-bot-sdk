import { expect, test } from "bun:test";
import { openDb } from "../src/storage/db";
import { TokenError, tokenChannel, tokenScope } from "../src/joystick/oauth";
import { Outbox } from "../src/runtime/outbox";
import { createStore } from "../src/storage/store";

const MIGRATIONS = new URL("./migrations", import.meta.url).pathname;

test("outbox paces sends, puts tips and whispers first, drops oldest replies", async () => {
  const sent: string[] = [];
  const box = new Outbox((_c, m) => void sent.push(m.text), 30, 2);
  for (const t of ["cmd1", "cmd2", "cmd3", "cmd4"]) box.enqueue("c", { kind: "command", text: t });
  box.enqueue("c", { kind: "tip", text: "tip1" });
  box.enqueue("c", { kind: "whisper", text: "w1", to: "bob" });
  expect(box.pending("c")).toEqual(["tip1", "w1", "cmd3", "cmd4"]);
  await Bun.sleep(10);
  expect(sent).toEqual(["tip1"]);
  await Bun.sleep(150);
  expect(sent).toEqual(["tip1", "w1", "cmd3", "cmd4"]);
  box.clear();
});

test("outbox keeps messages while the socket isn't ready, and sends them once it is", async () => {
  const sent: string[] = [];
  let open = false;
  const box = new Outbox((_c, m) => (open ? void sent.push(m.text) : false), 10, 5);
  box.enqueue("c", { kind: "whisper", text: "control link", to: "mod" });
  box.enqueue("c", { kind: "tip", text: "thanks" });
  await Bun.sleep(30);
  expect(sent).toEqual([]);
  expect(box.pending("c")).toEqual(["control link", "thanks"]);
  open = true;
  box.resume();
  await Bun.sleep(50);
  expect(sent).toEqual(["control link", "thanks"]);
  box.clear();
});

test("only invalid_grant counts as a revoked install; a bad client secret never does", () => {
  expect(new TokenError(400, '{"error":"invalid_grant"}').isRevoked).toBe(true);
  expect(new TokenError(401, '{"error":"invalid_grant"}').isRevoked).toBe(true);
  expect(new TokenError(401, '{"error":"invalid_client"}').isRevoked).toBe(false);
  expect(new TokenError(400, '{"error":"invalid_request"}').isRevoked).toBe(false);
  expect(new TokenError(401, "Unauthorized").isRevoked).toBe(false);
  expect(new TokenError(500, '{"error":"invalid_grant"}').isRevoked).toBe(false);
});

test("installs: one per channel, newest tokens win", () => {
  const store = createStore(openDb(":memory:", {}, MIGRATIONS), { now: () => 1 }, tokenChannel);
  const jwt = (channel_id: string, n: number) => `x.${Buffer.from(JSON.stringify({ channel_id, n })).toString("base64url")}.y`;
  expect(tokenChannel(jwt("chanA", 1))).toBe("chanA");
  expect(tokenChannel("not-a-jwt")).toBeNull();
  const a1 = store.installs.save({ accessToken: jwt("chanA", 1), refreshToken: "r1", expiresAt: 1 });
  const a2 = store.installs.save({ accessToken: jwt("chanA", 2), refreshToken: "r2", expiresAt: 2 });
  store.installs.save({ accessToken: jwt("chanB", 1), refreshToken: "rb", expiresAt: 1 });
  expect(a2.id).toBe(a1.id);
  const rows = store.installs.all();
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => r.channelId === "chanA")!.refreshToken).toBe("r2");
});

test("channel rows get a unique control secret on first use", () => {
  const store = createStore(openDb(":memory:", {}, MIGRATIONS), { now: () => 1 }, tokenChannel);
  const a = store.channels.get("a");
  const b = store.channels.get("b");
  expect(a.controlSecret).toHaveLength(43);
  expect(a.controlSecret).not.toBe(b.controlSecret);
  expect(store.channels.get("a").controlSecret).toBe(a.controlSecret);
  expect(store.channels.bySecret(a.controlSecret)?.channelId).toBe("a");
});

test("token scopes are read from the access token", () => {
  const jwt = (p: object) => `x.${Buffer.from(JSON.stringify(p)).toString("base64url")}.y`;
  expect(tokenScope(jwt({ scope: "chat:read chat:write" }))).toBe("chat:read chat:write");
  expect(tokenScope(jwt({ scope: ["chat:read", "chat:whisper:write"] }))).toBe("chat:read chat:whisper:write");
  expect(tokenScope(jwt({}))).toBeNull();
  expect(tokenScope("junk")).toBeNull();
});

test("outbox keeps at most 15 tip announcements waiting, but never drops whispers", () => {
  const box = new Outbox(() => false, 10, 5);
  box.enqueue("c", { kind: "whisper", text: "link", to: "mod" });
  for (let i = 0; i < 40; i++) box.enqueue("c", { kind: "tip", text: `tip${i}` });
  const p = box.pending("c");
  expect(p[0]).toBe("link");
  expect(p.filter((t) => t.startsWith("tip"))).toHaveLength(15);
  expect(p.at(-1)).toBe("tip39");
  box.clear();
});

test("event ids older than a week are pruned on a schedule, not by chance", () => {
  let now = 1_000_000_000_000;
  const store = createStore(openDb(":memory:", {}, MIGRATIONS), { now: () => now }, tokenChannel);
  expect(store.seen("old")).toBe(true);
  now += 8 * 86_400_000;
  store.pruneSeen();
  expect(store.seen("old")).toBe(true); // forgotten, so it counts as new again
});

test("important announcements are never dropped when too many tips are waiting", () => {
  const box = new Outbox(() => false, 10, 5);
  box.enqueue("c", { kind: "tip", text: "GOAL REACHED", important: true });
  for (let i = 0; i < 40; i++) box.enqueue("c", { kind: "tip", text: `chip${i}` });
  expect(box.pending("c")).toContain("GOAL REACHED");
  box.clear();
});
