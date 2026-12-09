// The gateway under failure: drops, long outages, rejected subscriptions, and token refreshes that go wrong.
import { afterEach, expect, test } from "bun:test";
import { Gateway, type GatewayInstall, type GatewayOptions } from "../../src/joystick/gateway";
import { TokenError, type OAuth, type Tokens } from "../../src/joystick/oauth";
import { createLogger } from "../../src/telemetry/log";

class FakeSocket {
  static all: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 1;
  closed = false;
  sent: string[] = [];
  onmessage?: ((e: { data: string }) => void) | null;
  onclose?: ((e: { code: number; reason: string }) => void) | null;
  onerror?: () => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
  }
  emit(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** Joystick confirms the subscription. */
  subscribe() {
    this.emit({ type: "welcome" });
    this.emit({ type: "confirm_subscription" });
  }
}
const RealSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.WebSocket = RealSocket;
});

const DAY = 86_400_000;
const install = (o: Partial<GatewayInstall> = {}): GatewayInstall => ({ id: 1, channelId: "ch", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Date.now() + 30 * DAY, ...o });
const fresh = (n: number) => ({ accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresAt: Date.now() + 10 * DAY, scope: null });
const revoked = () => new TokenError(400, '{"error":"invalid_grant"}');

function gateway(o: Partial<GatewayOptions> = {}) {
  globalThis.WebSocket = FakeSocket as any;
  FakeSocket.all = [];
  const lines: any[] = [];
  const events: any[] = [];
  const saved: { tokens: Tokens; used: string }[] = [];
  let revokedCalls = 0;
  const gw = new Gateway({
    install: install(),
    oauth: {} as OAuth,
    saveTokens: (_id, tokens, used) => void saved.push({ tokens, used }),
    tag: "test-bot",
    log: createLogger("test-bot", {}, (_level, line) => void lines.push(JSON.parse(line))),
    onEvent: (ev) => events.push(ev),
    onRevoked: () => void revokedCalls++,
    ...o,
  });
  return { gw, lines, events, saved, revoked: () => revokedCalls, logged: (event: string) => lines.filter((l) => l.event === event) };
}
const open = () => FakeSocket.all.filter((s) => !s.closed);

test("a drop during a long outage never leaves two sockets: the stale check can't start a second reconnect", async () => {
  const { gw, events } = gateway();
  gw.start();
  await Bun.sleep(0);
  const first = FakeSocket.all[0]!;
  first.readyState = 3;
  first.closed = true;
  first.onclose!({ code: 1006, reason: "" }); // dropped: one reconnect is now waiting out its backoff
  (gw as any).lastHeard = Date.now() - 31_000; // the wait outlasts the 30-second stale window
  gw.checkStale();
  await Bun.sleep(1200);

  expect(FakeSocket.all.length).toBe(2);
  expect(open()).toHaveLength(1);
  open()[0]!.subscribe();
  open()[0]!.emit({ message: { v: 2, type: "enter_stream", id: "p1", channel_id: "ch", data: { username: "v" } } });
  expect(events).toHaveLength(1);
  gw.stop();
  expect(open()).toHaveLength(0);
});

test("connecting again lets go of whatever socket was there, and a replaced socket's late close is ignored", async () => {
  const { gw, logged } = gateway();
  gw.start();
  await Bun.sleep(0);
  const first = FakeSocket.all[0]!;
  const lateClose = first.onclose!;
  (gw as any).connect(); // as if two reconnects had been scheduled
  expect(first.closed).toBe(true);
  expect(open()).toHaveLength(1);
  lateClose({ code: 1006, reason: "" }); // the old socket reports its close afterwards
  await Bun.sleep(1200);
  expect(FakeSocket.all.length).toBe(2);
  expect(logged("gateway.disconnected")).toHaveLength(0);
  gw.stop();
});

test("a rejected subscription is not left idle: the socket is dropped and the gateway reconnects", async () => {
  const { gw, logged } = gateway();
  gw.start();
  await Bun.sleep(0);
  const first = FakeSocket.all[0]!;
  first.emit({ type: "welcome" });
  first.emit({ type: "reject_subscription" });
  expect(first.closed).toBe(true);
  expect(logged("gateway.subscription_rejected")).toHaveLength(1);
  expect(logged("gateway.disconnected")[0]).toMatchObject({ code: 4002 });
  await Bun.sleep(1200);
  expect(open()).toHaveLength(1);
  open()[0]!.subscribe();
  expect(gw.connected).toBe(true);
  gw.stop();
});

test("a refresh that finishes after the gateway was stopped still stores the new tokens", async () => {
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  const oauth = { refresh: async () => (await answered, fresh(2)) } as unknown as OAuth;
  const { gw, saved } = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth });
  gw.start(); // the token is due: a refresh starts
  await Bun.sleep(5);
  gw.stop(); // the process is told to stop while Joystick is answering
  release();
  await Bun.sleep(10);

  // Joystick has retired refresh-1: losing refresh-2 here would lose the install at the next start.
  expect(saved).toEqual([{ tokens: { accessToken: "access-2", refreshToken: "refresh-2", expiresAt: expect.any(Number) }, used: "refresh-1" }]);
  expect(FakeSocket.all).toHaveLength(0); // and a stopped gateway doesn't connect
});

test("refreshed tokens that can't be stored are kept, the failure is logged once, and storing is retried", async () => {
  let diskFull = true;
  const saved: Tokens[] = [];
  const oauth = { refresh: async () => fresh(2) } as unknown as OAuth;
  const { gw, logged } = gateway({
    install: install({ expiresAt: Date.now() + 1000 }),
    oauth,
    saveTokens: (_id, tokens) => {
      if (diskFull) throw new Error("database or disk is full");
      saved.push(tokens);
    },
  });
  gw.start();
  await Bun.sleep(10);
  expect(await gw.token()).toBe("access-2"); // still working from memory
  expect(FakeSocket.all[0]!.url).toContain("access-2");
  (gw as any).saveUnsaved();
  expect(logged("gateway.token_save_failed")).toHaveLength(1);

  diskFull = false;
  (gw as any).saveUnsaved();
  expect(saved.map((t) => t.refreshToken)).toEqual(["refresh-2"]);
  expect(logged("gateway.token_saved")).toHaveLength(1);
  gw.stop();
});

test("a rejected refresh token alone doesn't delete an install: Joystick is asked whether the access token is dead too", async () => {
  // The access token still works: the newest refresh token was lost (a restored backup, a crash), not revoked.
  const alive = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth: { refresh: async () => Promise.reject(revoked()), introspect: async () => ({ active: true }) } as unknown as OAuth });
  alive.gw.start();
  await Bun.sleep(10);
  expect(alive.revoked()).toBe(0);
  expect(alive.logged("gateway.refresh_token_rejected")).toHaveLength(1);
  expect(FakeSocket.all).toHaveLength(1); // it carries on with the access token it has
  alive.gw.stop();

  // Joystick can't be asked: not known either way, so nothing is deleted.
  const unknown = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth: { refresh: async () => Promise.reject(revoked()), introspect: async () => Promise.reject(new Error("timeout")) } as unknown as OAuth });
  unknown.gw.start();
  await Bun.sleep(10);
  expect(unknown.revoked()).toBe(0);
  unknown.gw.stop();

  // Both dead: the streamer really did remove the bot.
  const dead = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth: { refresh: async () => Promise.reject(revoked()), introspect: async () => ({ active: false }) } as unknown as OAuth });
  dead.gw.start();
  await Bun.sleep(10);
  expect(dead.revoked()).toBe(1);
  expect(FakeSocket.all).toHaveLength(0);
});
