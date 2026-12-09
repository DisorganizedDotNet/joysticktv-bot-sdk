# joysticktv-bot-sdk

An unofficial SDK for building [Joystick.tv](https://joystick.tv) chat bots with [Bun](https://bun.sh). It is not made
or endorsed by Joystick.

**Status: pre-release.** The API will change, and it is not published to a package registry yet.

## What it does

You describe a bot: its commands, its settings, its database tables and what it does on a tip or a chat message. The
SDK does the rest:

- **Installs.** Sends a streamer to Joystick to approve the bot, stores their tokens and refreshes them. When the
  streamer removes the bot (Joystick's `uninstalled` event, or a token Joystick no longer accepts), the tokens are
  deleted and your `onUninstall` runs.
- **The gateway.** Keeps the connection to Joystick open, reconnects when it drops, and turns its events into tips,
  chat messages, edited messages, viewers arriving or leaving, and stream starts and ends. Every other event Joystick
  sends (follows, subscriptions, tip goals, and whatever it adds next) reaches `onStreamEvent` with its data.
- **Commands.** Parses `!word verb arguments`, checks who may run each verb, and calls your handler. `help`, a control
  link and an overlay link are built in.
- **Protection.** Per-viewer cooldowns, per-channel limits, blocked viewers, a pause switch, safe handling of viewer
  text, and paced outgoing chat. An event delivered twice is acted on once, and a message that isn't public is never
  answered in public chat.
- **Joystick's REST API.** One typed method per documented endpoint: `rt.joystick(channelId).moderation.mute(id)`,
  `.tipMenus.list()`, `.followers()`, `.stream.update({ … })`.
- **Streamer controls.** A settings schema and an HTTP API behind a secret link per channel, for a control page.
- **Storage.** One SQLite file per bot, with [Drizzle](https://orm.drizzle.team) migrations.
- **Logs.** One JSON object per line, never carrying usernames, chat text, tokens or control secrets.

It is for server-side bots: Joystick's "confidential" clients, which hold a client secret. The PKCE flow for desktop
apps isn't included.

## A bot

```ts
import { createBot, defineCommands } from "joysticktv-bot-sdk";

createBot({
  info: { name: "Ping", slug: "ping", command: "ping", emoji: "🏓", operatorName: "You", contactEmail: "you@example.com" },
  scopes: ["chat:read", "chat:write"],
  migrationsFolder: new URL("../drizzle", import.meta.url).pathname,
  commands: defineCommands({ status: { what: "Answers pong", reply: "chat" } }, { overlay: false }),
  handlers: { status: (ctx) => ctx.reply("pong") },
}).start();
```

A viewer who types `!ping` gets `pong`.

The bot reads its settings from the environment:

| Variable | What it is |
|---|---|
| `JOYSTICK_CLIENT_ID`, `JOYSTICK_CLIENT_SECRET` | From the bot's application page on Joystick |
| `PUBLIC_URL` | Where the bot is reachable. Set the application's redirect URL to `<PUBLIC_URL>/callback` |
| `PORT` | Port to listen on (default 3000) |
| `DB_PATH` | The SQLite file (default `<slug>.sqlite`) |

The SDK's own tables (`joysticktv-bot-sdk/schema`) go in your Drizzle schema next to your bot's, so one set of
migrations covers both.

If the bot runs behind a proxy or CDN, set `clientIp` on the bot definition so the per-visitor rate limit counts
visitors and not the proxy.

## Testing a bot

`joysticktv-bot-sdk/testing` builds a bot with an in-memory database, a fake clock and captured chat output, and lets a
test send it tips and chat messages. Nothing in a test reaches the network.

## Working on the SDK

```sh
bun install
scripts/checks.sh all    # everything CI runs: tests, typecheck, migrations, audit, secret scan, lint, code scan
```

The scanners run from pinned Docker images, so `all` needs Docker. `scripts/checks.sh tests typecheck` needs only Bun.

## Security

See [SECURITY.md](SECURITY.md).
