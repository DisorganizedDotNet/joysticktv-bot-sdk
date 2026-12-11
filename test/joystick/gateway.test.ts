// The gateway under failure: drops, long outages, rejected subscriptions, and token refreshes that go wrong.
import { afterEach, expect, test } from "bun:test";
import { Gateway, REFRESH_RETRY_MAX_MS, REFRESH_RETRY_MS, type GatewayInstall, type GatewayOptions } from "../../src/joystick/gateway";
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
  expect(logged("gateway.subscription_refused")).toHaveLength(1);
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
  expect(logged("gateway.token_save_recovered")).toHaveLength(1);
  gw.stop();
});

test("a rejected refresh token alone doesn't delete an install: Joystick is asked whether the access token is dead too", async () => {
  // The access token still works: the newest refresh token was lost (a restored backup, a crash), not revoked.
  const alive = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth: { refresh: async () => Promise.reject(revoked()), introspect: async () => ({ active: true }) } as unknown as OAuth });
  alive.gw.start();
  await Bun.sleep(10);
  expect(alive.revoked()).toBe(0);
  expect(alive.logged("gateway.refresh_token_refused")).toHaveLength(1);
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

// ---------- found by review of the first fixes ----------

test("a failed store followed by another refresh still ends with the newest tokens stored, against what the store really holds", async () => {
  const { openDb } = await import("../../src/storage/db");
  const { createStore } = await import("../../src/storage/store");
  const { tokenChannel } = await import("../../src/joystick/oauth");
  const jwt = (n: number) => `x.${Buffer.from(JSON.stringify({ channel_id: "ch", n })).toString("base64url")}.y`;
  const store = createStore(openDb(":memory:", {}), { now: () => 1 }, tokenChannel);
  const row = store.installs.save({ accessToken: jwt(1), refreshToken: "refresh-1", expiresAt: Date.now() + 1000 });
  let n = 1;
  let busy = true;
  const oauth = { refresh: async () => (n++, { accessToken: jwt(n), refreshToken: `refresh-${n}`, expiresAt: Date.now() + 1000, scope: null }) } as unknown as OAuth;
  const { gw, logged } = gateway({
    install: row as GatewayInstall,
    oauth,
    saveTokens: (id, tokens, stored) => {
      if (busy) throw new Error("SQLITE_BUSY");
      return store.installs.rotate(id, tokens, stored);
    },
  });
  gw.start();
  await Bun.sleep(10); // refresh-2 issued; storing it fails
  await gw.token(true); // refresh-3 issued before any retry; storing fails again
  expect(store.installs.byChannel("ch")!.refreshToken).toBe("refresh-1");
  expect(logged("gateway.token_save_recovered")).toHaveLength(0); // nothing claimed to be stored

  busy = false;
  (gw as any).saveUnsaved();
  expect(store.installs.byChannel("ch")!.refreshToken).toBe("refresh-3"); // what Joystick now expects
  expect(logged("gateway.token_save_recovered")).toHaveLength(1);
  expect(logged("gateway.token_save_refused")).toHaveLength(0);

  await gw.token(true); // and the next refresh replaces refresh-3, not something older
  expect(store.installs.byChannel("ch")!.refreshToken).toBe("refresh-4");
  gw.stop();
});

test("stopping makes one last attempt to store tokens that couldn't be stored, and `settled` waits for a refresh in flight", async () => {
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  const stored: string[] = [];
  const oauth = { refresh: async () => (await answered, fresh(2)) } as unknown as OAuth;
  const { gw } = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth, saveTokens: (_id, tokens) => void stored.push(tokens.refreshToken) });
  gw.start();
  await Bun.sleep(5);
  gw.stop();
  const settled = gw.settled();
  let done = false;
  void settled.then(() => (done = true));
  await Bun.sleep(10);
  expect(done).toBe(false); // Joystick hasn't answered yet: not settled
  release();
  await settled;
  expect(stored).toEqual(["refresh-2"]);
});

test("a rejected refresh token is presented once, not on every call; the install goes only when Joystick says its access token is dead too", async () => {
  let refreshes = 0;
  let accessTokenAlive = true;
  const oauth = {
    refresh: async () => (refreshes++, Promise.reject(revoked())),
    introspect: async () => ({ active: accessTokenAlive }),
  } as unknown as OAuth;
  const { gw, revoked: revokedCalls, logged } = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth });
  gw.start();
  await Bun.sleep(10);
  expect(refreshes).toBe(1);
  for (let i = 0; i < 5; i++) expect(await gw.token()).toBe("access-1"); // REST carries on with the token it has
  expect(refreshes).toBe(1);
  expect(logged("gateway.refresh_token_refused")).toHaveLength(1);

  // A REST call gets a 401 and asks for a fresh token. One 401 is not proof: Joystick is asked, says the access
  // token still works, and the install stays.
  expect(gw.token(true)).rejects.toThrow();
  await Bun.sleep(10);
  expect(revokedCalls()).toBe(0);
  expect(refreshes).toBe(1);

  // The gateway closes the socket as unauthorized while Joystick still says the token works (a bad minute on its
  // side): not removed, and it reconnects.
  const ws = FakeSocket.all.at(-1)!;
  ws.subscribe();
  ws.readyState = 3;
  ws.closed = true;
  ws.onclose!({ code: 4401, reason: "unauthorized" });
  await Bun.sleep(10);
  expect(revokedCalls()).toBe(0);
  await Bun.sleep(1200);
  expect(open()).toHaveLength(1);

  // Now Joystick says the access token is dead as well: that is a removed install.
  accessTokenAlive = false;
  const again = open()[0]!;
  again.readyState = 3;
  again.closed = true;
  again.onclose!({ code: 4401, reason: "unauthorized" });
  await Bun.sleep(10);
  expect(revokedCalls()).toBe(1);
  expect(refreshes).toBe(1); // the dead refresh token was never presented a second time
  await Bun.sleep(2300);
  expect(open()).toHaveLength(0); // stopped for good: no reconnect
});

/** Runs `fn` with the wall clock moved forward by `ms` from then on (the gateway reads `Date.now`). */
function later(ms: number) {
  const real = Date.now;
  const from = real() + ms;
  const started = real();
  Date.now = () => from + (real() - started);
  return () => void (Date.now = real);
}

test("a refresh whose answer never arrived is not blindly repeated: there is a wait, then Joystick is asked whether the token was spent", async () => {
  let refreshes = 0;
  const asked: string[] = [];
  const oauth = {
    refresh: async () => {
      refreshes++;
      if (refreshes === 1) throw new Error("The operation timed out"); // no answer: did Joystick complete it?
      return fresh(2);
    },
    introspect: async (token: string) => (asked.push(token), { active: true }),
  } as unknown as OAuth;
  const { gw, saved, logged } = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth });
  gw.start();
  await Bun.sleep(10);
  expect(refreshes).toBe(1);

  // Straight away: nothing is tried again yet, however many callers ask. A token that is merely due is used as it is.
  for (let i = 0; i < 20; i++) expect(await gw.token()).toBe("access-1");
  expect(gw.token(true)).rejects.toThrow();
  await Bun.sleep(5);
  expect(refreshes).toBe(1);
  expect(asked).toEqual([]);
  expect(logged("gateway.token_refresh_failed")).toHaveLength(1); // said once, not once per caller

  // After the wait: Joystick says the token is still good (the refresh didn't go through), so it is presented again.
  const back = later(REFRESH_RETRY_MS + 1000);
  try {
    expect(await gw.token(true)).toBe("access-2");
    expect(asked).toEqual(["refresh-1"]);
    expect(saved.map((s) => s.tokens.refreshToken)).toEqual(["refresh-2"]);
  } finally {
    back();
    gw.stop();
  }
});

test("Joystick not vouching for a refresh token is never by itself a reason to give an install up", async () => {
  // Joystick's docs show introspection for access tokens only. If it answers "inactive" for every refresh token, a
  // single lost answer must not cost the install: Joystick has refused nothing.
  let refreshes = 0;
  let accessAlive = true;
  const oauth = {
    refresh: async () => {
      refreshes++;
      if (refreshes === 1) throw new TokenError(503, "unavailable");
      return fresh(2);
    },
    introspect: async (token: string) => ({ active: token.startsWith("refresh") ? false : accessAlive }),
  } as unknown as OAuth;
  const { gw, saved, revoked: revokedCalls, logged } = gateway({ install: install({ expiresAt: Date.now() + 3_600_000 }), oauth }); // due, not expired
  gw.start();
  await Bun.sleep(10);
  let back = later(REFRESH_RETRY_MS + 1000);
  try {
    // The access token still works: wait, present nothing (a spent refresh token would revoke the working one too).
    for (let i = 0; i < 5; i++) expect(await gw.token()).toBe("access-1");
    expect(refreshes).toBe(1);
    expect(logged("gateway.token_refresh_refused")).toHaveLength(1);
    expect(logged("gateway.refresh_token_refused")).toEqual([]);
    expect(revokedCalls()).toBe(0);

    // The access token has died: nothing is left to lose, so the refresh token is presented and Joystick's own
    // answer decides. Here it was good all along.
    accessAlive = false;
    back();
    back = later(REFRESH_RETRY_MAX_MS + REFRESH_RETRY_MS + 2000);
    expect(await gw.token()).toBe("access-2");
    expect(saved.map((s) => s.tokens.refreshToken)).toEqual(["refresh-2"]);
    expect(revokedCalls()).toBe(0);
  } finally {
    back();
    gw.stop();
  }
});

test("an error answer from introspection neither wedges an install nor counts as the token endpoint's refusal", async () => {
  // What Joystick answers when asked about a refresh token is unknown. Suppose it is an error, even one that reads
  // like a refusal.
  for (const answer of [new TokenError(400, '{"error":"unsupported_token_type"}'), new TokenError(400, '{"error":"invalid_grant"}'), new Error("answered without `active`")]) {
    let refreshes = 0;
    let accessAlive = true;
    const oauth = {
      refresh: async () => {
        refreshes++;
        if (refreshes === 1) throw new Error("The operation timed out");
        return fresh(2);
      },
      introspect: async (token: string) => {
        if (token.startsWith("refresh")) throw answer;
        return { active: accessAlive };
      },
    } as unknown as OAuth;
    const { gw, saved, revoked: revokedCalls, logged } = gateway({ install: install({ expiresAt: Date.now() + 3_600_000 }), oauth });
    gw.start();
    await Bun.sleep(10);
    let back = later(REFRESH_RETRY_MS + 1000);
    try {
      expect(await gw.token()).toBe("access-1"); // held: the access token works
      expect(logged("gateway.token_refresh_refused")).toHaveLength(1);
      accessAlive = false;
      back();
      back = later(REFRESH_RETRY_MAX_MS + REFRESH_RETRY_MS + 2000);
      expect(await gw.token()).toBe("access-2"); // not wedged: presented once the access token is dead
      expect(saved.map((s) => s.tokens.refreshToken)).toEqual(["refresh-2"]);
      expect(revokedCalls()).toBe(0);
      expect(logged("gateway.refresh_token_refused")).toEqual([]);
    } finally {
      back();
      gw.stop();
    }
  }
});

test("when Joystick can't say whether the access token works, that is an ordinary failure; past its own expiry it isn't asked", async () => {
  let refreshes = 0;
  const asked: string[] = [];
  const oauth = {
    refresh: async () => {
      refreshes++;
      if (refreshes === 1) throw new Error("The operation timed out");
      return fresh(2);
    },
    introspect: async (token: string) => {
      asked.push(token);
      if (token.startsWith("refresh")) return { active: false };
      throw new TokenError(400, '{"error":"invalid_grant"}'); // the introspection endpoint itself answers oddly
    },
  } as unknown as OAuth;
  const { gw, revoked: revokedCalls, logged } = gateway({ install: install({ expiresAt: Date.now() + 3_600_000 }), oauth });
  gw.start();
  await Bun.sleep(10);
  let back = later(REFRESH_RETRY_MS + 1000);
  try {
    expect(await gw.token()).toBe("access-1");
    expect(refreshes).toBe(1); // nothing presented: not known whether the access token works
    expect(revokedCalls()).toBe(0);
    expect(logged("gateway.refresh_token_refused")).toEqual([]);
    expect(logged("gateway.token_refresh_failed")).toHaveLength(2); // the timeout, and this

    back();
    back = later(3_600_000 + REFRESH_RETRY_MAX_MS); // the access token's own expiry has passed
    const before = asked.filter((t) => t.startsWith("access")).length;
    expect(await gw.token()).toBe("access-2");
    expect(asked.filter((t) => t.startsWith("access")).length).toBe(before);
  } finally {
    back();
    gw.stop();
  }
});

test("stopped while Joystick was being asked about the tokens: no refresh is sent afterwards; a token that is merely due is still handed out", async () => {
  let refreshes = 0;
  let answer!: () => void;
  const oauth = {
    refresh: async () => {
      refreshes++;
      throw new Error("The operation timed out");
    },
    introspect: async () => (await new Promise<void>((r) => (answer = r)), { active: true }),
  } as unknown as OAuth;
  const { gw } = gateway({ install: install({ expiresAt: Date.now() + 3_600_000 }), oauth });
  gw.start();
  await Bun.sleep(10);
  expect(refreshes).toBe(1);
  const back = later(REFRESH_RETRY_MS + 1000);
  try {
    const pending = gw.token(); // starts a refresh: it is at "asking about the refresh token"
    await Bun.sleep(5);
    gw.stop();
    answer();
    expect(await pending.catch(() => "rejected")).toBeDefined();
    await Bun.sleep(10);
    expect(refreshes).toBe(1);
    expect(await gw.token()).toBe("access-1"); // due, stopped: handed out as it is
    expect(gw.token(true)).rejects.toThrow();
  } finally {
    back();
  }
});

test("while a refresh token stands refused, REST failures ask about the access token at most every 30 seconds, even when asking fails", async () => {
  let introspections = 0;
  const oauth = {
    refresh: async () => Promise.reject(revoked()),
    introspect: async () => (introspections++, Promise.reject(new Error("unreachable"))),
  } as unknown as OAuth;
  const { gw, revoked: revokedCalls } = gateway({ install: install({ expiresAt: Date.now() + 3_600_000 }), oauth });
  await gw.token(); // refused: asked once
  for (let i = 0; i < 50; i++) await gw.token(true).catch(() => {});
  expect(introspections).toBe(1);
  const back = later(31_000);
  try {
    for (let i = 0; i < 50; i++) await gw.token(true).catch(() => {});
    expect(introspections).toBe(2);
    expect(revokedCalls()).toBe(0);
  } finally {
    back();
    gw.stop();
  }
});

test("a stopped connection starts no refresh; many callers of one failed refresh are one failure", async () => {
  let refreshes = 0;
  let introspections = 0;
  const oauth = {
    refresh: async () => (refreshes++, await Bun.sleep(5), Promise.reject(new TokenError(503, "unavailable"))),
    introspect: async () => (introspections++, { active: true }),
  } as unknown as OAuth;
  const { gw, logged } = gateway({ install: install({ expiresAt: Date.now() + 1000 }), oauth });
  // No start: only REST callers, fifty at once.
  const all = await Promise.allSettled(Array.from({ length: 50 }, () => gw.token()));
  expect(all.every((r) => r.status === "fulfilled" && r.value === "access-1")).toBe(true);
  expect(refreshes).toBe(1);
  expect(introspections).toBe(0);
  expect(logged("gateway.token_refresh_failed")).toHaveLength(1);

  gw.stop();
  const back = later(REFRESH_RETRY_MAX_MS + 1000);
  try {
    expect(gw.token(true)).rejects.toThrow();
    await Bun.sleep(10);
    expect(refreshes).toBe(1);
  } finally {
    back();
  }
});

test("a callback that throws never leaves the gateway without a socket or a reconnect", async () => {
  const { gw } = gateway({
    install: install({ expiresAt: Date.now() + 1000 }),
    oauth: { refresh: async () => fresh(2) } as unknown as OAuth,
    onRefresh: () => {
      throw new Error("metrics exporter exploded");
    },
    onConnected: () => {
      throw new Error("so did this");
    },
  });
  gw.start();
  await Bun.sleep(20);
  expect(open()).toHaveLength(1);
  open()[0]!.subscribe();
  expect(gw.connected).toBe(true);
  gw.stop();
});

test("if removing a revoked install fails, nothing ends the process and the gateway keeps going until it can", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  let databaseBusy = true;
  let removed = 0;
  const oauth = { refresh: async () => Promise.reject(revoked()), introspect: async () => ({ active: false }) } as unknown as OAuth;
  const { gw, logged } = gateway({
    oauth,
    onRevoked: () => {
      if (databaseBusy) throw new Error("database is locked");
      removed++;
    },
  });
  gw.start();
  await Bun.sleep(0);
  const first = FakeSocket.all[0]!;
  first.subscribe();
  first.readyState = 3;
  first.closed = true;
  first.onclose!({ code: 4401, reason: "unauthorized" });
  await Bun.sleep(20);
  expect(logged("gateway.revoke_failed")).toHaveLength(1);
  expect(removed).toBe(0);
  await Bun.sleep(1200); // it reconnects (and Joystick will refuse it again)
  expect(open()).toHaveLength(1);

  databaseBusy = false;
  const second = open()[0]!;
  second.readyState = 3;
  second.closed = true;
  second.onclose!({ code: 4401, reason: "unauthorized" });
  await Bun.sleep(20);
  expect(removed).toBe(1);
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

test("calls to Joystick's OAuth endpoints carry a time limit, and what they report is only a status and a plain error code", async () => {
  const { createOAuth } = await import("../../src/joystick/oauth");
  const { JoystickApiError } = await import("../../src/joystick/http");
  const signals: (AbortSignal | null | undefined)[] = [];
  const oauth = createOAuth({ clientId: "i", clientSecret: "s", publicUrl: "http://localhost" }, ["chat:read"], async (_url, init) => {
    signals.push(init?.signal);
    return new Response(JSON.stringify({ active: true, access_token: "a", refresh_token: "r", expires_in: 10 }), { status: 200 });
  });
  await oauth.refresh("r");
  await oauth.introspect("a");
  await oauth.revoke("r");
  expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);

  expect(new TokenError(400, '{"error":"viewer Zelda said <script>"}').code).toBeNull();
  expect(new TokenError(400, '{"error":"viewer Zelda said <script>"}').message).toBe("Token request failed: 400");
  expect(new TokenError(400, '{"error":"invalid_grant"}').isRevoked).toBe(true);
  expect(new JoystickApiError(422, JSON.stringify({ errors: { "viewer Zelda said <script>": ["x"], user: ["y"] } }), "POST", "/chat/messages").message).toBe("Joystick API POST /chat failed: 422 (user)");
});
