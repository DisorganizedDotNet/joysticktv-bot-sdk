// A stand-in for Joystick that behaves as its developer docs describe: OAuth with rotating refresh tokens (reuse of an
// old one revokes the install), token introspection and revocation, the gateway (welcome, subscribe, actions, events
// sent to every one of the bot's connections), and the two REST endpoints a plain bot calls.
export type FakeInstall = { channel: string; access: string; refresh: string; used: Set<string>; active: boolean; n: number };

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

export function fakeJoystick() {
  const installs = new Map<string, FakeInstall>();
  const codes = new Map<string, string>();
  const sockets = new Set<any>();
  const actions: { channel: string; viaToken: string; via?: "rest"; data: any }[] = [];
  const rest: { method: string; path: string; auth: string | null; body: string }[] = [];
  const tokenCalls: string[] = [];

  const mint = (i: FakeInstall) => {
    i.n++;
    i.access = `h.${b64({ channel_id: i.channel, scope: "chat:read chat:write chat:whisper:write stream:read", n: i.n })}.s`;
    i.refresh = `refresh-${i.channel}-${i.n}`;
  };
  const byAccess = (t: string | null) => [...installs.values()].find((i) => i.active && i.access === t);
  const tokens = (i: FakeInstall) => Response.json({ access_token: i.access, token_type: "Bearer", expires_in: 864000, refresh_token: i.refresh });

  const server = Bun.serve({
    // 127.0.0.1, not every address: a listener on every address can be given a port number that another program
    // already holds on 127.0.0.1, and requests to 127.0.0.1 then go to that program, not here.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/cable") {
        const token = url.searchParams.get("token");
        return (srv as any).upgrade(req, { data: { token, ok: !!byAccess(token), subscribed: false } }) ? undefined : new Response("no", { status: 400 });
      }
      const body = await req.text();
      const form = new URLSearchParams(body);
      if (url.pathname === "/api/oauth/token") {
        tokenCalls.push(`${form.get("grant_type")}:${form.get("code") ?? form.get("refresh_token")}`);
        if (form.get("grant_type") === "authorization_code") {
          const channel = codes.get(form.get("code") ?? "");
          if (!channel) return Response.json({ error: "invalid_grant" }, { status: 400 });
          codes.delete(form.get("code")!);
          const i = installs.get(channel) ?? { channel, access: "", refresh: "", used: new Set<string>(), active: true, n: 0 };
          i.active = true;
          mint(i);
          installs.set(channel, i);
          return tokens(i);
        }
        const presented = form.get("refresh_token")!;
        const i = [...installs.values()].find((x) => x.refresh === presented || x.used.has(presented));
        if (!i || !i.active) return Response.json({ error: "invalid_grant" }, { status: 400 });
        if (i.used.has(presented)) {
          i.active = false; // a refresh token presented twice: everything for the install is revoked
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        i.used.add(presented);
        mint(i);
        return tokens(i);
      }
      if (url.pathname === "/api/oauth/introspect") {
        const t = form.get("token");
        const i = [...installs.values()].find((x) => x.active && (x.access === t || x.refresh === t));
        return Response.json(i ? { active: true, username: "streamer" } : { active: false });
      }
      if (url.pathname === "/api/oauth/revoke") {
        const i = [...installs.values()].find((x) => x.refresh === form.get("token"));
        if (i) i.active = false;
        return new Response("", { status: 200 });
      }
      rest.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization"), body });
      const i = byAccess((req.headers.get("authorization") ?? "").replace("Bearer ", ""));
      if (!i) return [...installs.values()].some((x) => !x.active) ? Response.json({ errors: { bot: ["This bot has not been installed"] } }, { status: 400 }) : new Response("unauthorized", { status: 401 });
      if (url.pathname === "/api/v1/me/stream") return Response.json({ channel_id: i.channel, live: false });
      if (url.pathname === "/api/v1/chat/whispers") {
        const w = JSON.parse(body);
        actions.push({ channel: i.channel, viaToken: i.access, via: "rest", data: { action: "send_whisper", username: w.username, text: w.text } });
        return Response.json({ sent: true, username: w.username }, { status: 201 });
      }
      // Chat over REST: posted in the channel the token was installed on.
      if (url.pathname === "/api/v1/chat/messages" && req.method === "POST") {
        actions.push({ channel: i.channel, viaToken: i.access, via: "rest", data: { action: "send_message", text: JSON.parse(body).text } });
        return Response.json({ sent: true, send_mode: "bot", text: JSON.parse(body).text });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws: any) {
        if (!ws.data.ok) return ws.close(4401, "unauthorized");
        sockets.add(ws);
        ws.send(JSON.stringify({ type: "welcome" }));
      },
      message(ws: any, raw) {
        const msg = JSON.parse(String(raw));
        if (msg.command === "subscribe") {
          ws.data.subscribed = true;
          ws.data.identifier = msg.identifier;
          return ws.send(JSON.stringify({ type: "confirm_subscription", identifier: msg.identifier }));
        }
        if (msg.command === "message") {
          const data = JSON.parse(msg.data);
          // As the real gateway answers (seen live, 2026-12-11): an action for a channel other than the one the
          // connection's token was installed on is refused.
          const own = byAccess(ws.data.token)?.channel;
          if (data.channel_id != null && own !== undefined && String(data.channel_id) !== own)
            return ws.send(JSON.stringify({ identifier: ws.data.identifier, message: { error: "channel_id must be the channel this token was installed on" } }));
          actions.push({ channel: data.channel_id, viaToken: ws.data.token, data });
        }
      },
      close(ws: any) {
        sockets.delete(ws);
      },
    },
  });

  const base = `http://127.0.0.1:${server.port}`;
  const handedOut = new Set<number>();
  const RealSocket = globalThis.WebSocket;
  return {
    port: server.port,
    installs,
    actions,
    rest,
    tokenCalls,
    sockets,
    /**
     * A port for a bot under test to listen on: free on 127.0.0.1 right now, never this fake's own, and not handed
     * out before.
     */
    freePort(): number {
      for (;;) {
        const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
        const port = probe.port!;
        probe.stop(true);
        if (port !== server.port && !handedOut.has(port)) return handedOut.add(port), port;
      }
    },
    /** A code a streamer's approval would produce for the channel. */
    approve(channel: string) {
      const code = `code-${channel}-${crypto.randomUUID()}`;
      codes.set(code, channel);
      return code;
    },
    /** As Joystick does: every one of the bot's connections gets every channel's events. */
    emit(ev: object) {
      for (const ws of sockets) if (ws.data.subscribed) ws.send(JSON.stringify({ identifier: ws.data.identifier, message: { v: 2, occurred_at: new Date().toISOString(), ...ev } }));
    },
    subscribed: (channel: string) => [...sockets].filter((ws) => ws.data.subscribed && ws.data.token === installs.get(channel)?.access).length,
    socketsOf: (channel: string) => [...sockets].filter((ws) => ws.data.token === installs.get(channel)?.access),
    /** `fetch` for the SDK's `opts.fetch`: Joystick's host becomes this fake. */
    fetch: (url: string, init?: RequestInit) => fetch(String(url).replace("https://api.joystick.tv", base), init),
    /** Points `WebSocket` at the fake until `stop()`. */
    takeOverSockets() {
      globalThis.WebSocket = class extends RealSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(String(url).replace("wss://api.joystick.tv", `ws://127.0.0.1:${server.port}`), protocols);
        }
      } as any;
    },
    stop() {
      globalThis.WebSocket = RealSocket;
      server.stop(true);
    },
  };
}
