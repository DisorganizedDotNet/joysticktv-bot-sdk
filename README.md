# joysticktv-bot-sdk

An unofficial SDK for building [Joystick.tv](https://joystick.tv) chat bots with [Bun](https://bun.sh). It is not made
or endorsed by Joystick.

**Status: early (0.x).** The API will still change between minor versions.

## What it does

You describe a bot: its commands, its settings, its database tables and what it does on a tip or a chat message. The
SDK does the rest:

- **Installs.** Sends a streamer to Joystick to approve the bot, stores their tokens and refreshes them. When the
  streamer removes the bot (Joystick's `uninstalled` event, or a token Joystick no longer accepts), the tokens are
  deleted and your `onUninstall` runs.
- **The gateway.** Keeps the connection to Joystick open, reconnects when it drops, and turns its events into tips,
  chat messages, edited messages, viewers arriving or leaving, and stream starts and ends. Every other event Joystick
  sends (follows, subscriptions, tip goals, and whatever it adds next) reaches `onStreamEvent` with its data.
- **Tips.** Stored before your handler runs and retried if it fails. An `onTip` that doesn't return a promise runs
  all-or-nothing: what it writes and the chat it queues are undone if it throws. An async one can't be made atomic, so
  it must be safe to run twice. What a viewer typed
  after `!tip <amount>` isn't in Joystick's tip event; with `typedTipMessages` the SDK pairs the tip with the viewer's
  own chat line so `tip.message` has it ([docs/migrations.md](docs/migrations.md)).
- **Streams.** Knows whether each channel is live (Joystick's start and end events, and its stream status every
  minute) and keeps its streams, numbered from 1, in the database: `rt.streams.current(channelId)`, with
  `onStreamStart` and `onStreamEnd` once per stream. A restart mid-stream carries on in the same stream, and a start
  or end the bot missed is caught up from the stream status. `rt.isStreamer(channelId, username)` tells the channel's
  owner.
- **Commands.** Matches messages to your commands (any trigger: `!points`, `!points board`, `?q`), checks who may run
  each (the channel's owner is whoever Joystick names as its streamer, never just someone with a streamer badge),
  parses typed arguments, and calls your handler. The commands are all yours; help and the overlay and control links
  are helpers you offer under whatever command you like ([docs/commands.md](docs/commands.md)).
- **Protection.** Per-viewer cooldowns, per-channel limits, blocked viewers, a pause switch, safe handling of viewer
  text, and paced outgoing chat. A chat message, tip or stream event delivered twice is acted on once (edited messages
  and viewers arriving or leaving aren't checked), and a message that isn't public is never answered in public chat.
- **Joystick's REST API.** One typed method per documented endpoint: `rt.joystick(channelId).moderation.mute(messageId)`,
  `.tipMenus.list()`, `.followers()`, `.stream.update({ … })`.
- **Streamer controls (optional).** Settings, pause, blocked viewers and your own actions, reachable over an HTTP API
  behind a secret per channel (for your control page, or a Discord bot), as chat commands, or in process
  ([docs/control.md](docs/control.md)). The SDK serves no page by itself; it ships optional ones a bot's site can use
  ([docs/site.md](docs/site.md)).
- **Defaults you can change.** The SDK's timings, limits, addresses and texts each have a default a bot can change
  ([docs/tuning.md](docs/tuning.md)).
- **Storage.** One SQLite file per bot. The SDK migrates its own tables; yours use [Drizzle](https://orm.drizzle.team).
- **Telemetry.** JSON logs, OpenTelemetry traces and metrics, an error hook and OpenFeature flags, none of it ever
  carrying usernames, chat text, tokens or control secrets.

It is for server-side bots: Joystick's "confidential" clients, which hold a client secret. The PKCE flow for desktop
apps isn't included.

## A bot

```ts
import { createBot, defineCommands } from "@disorganizeddotnet/joysticktv-bot-sdk";

createBot({
  info: { name: "Ping", slug: "ping", emoji: "🏓", operatorName: "You", contactEmail: "you@example.com" },
  scopes: ["chat:read", "chat:write", "stream:read"],
  commands: defineCommands({ ping: { trigger: "!ping", what: "Answers pong", reply: "chat" } }),
  handlers: { ping: (ctx) => ctx.reply("pong") },
}).start();
```

A viewer who types `!ping` gets `pong`.

Scopes the SDK itself relies on: `stream:read` (tips, stream start and end, and the live check it makes every minute)
and `chat:whisper:write` (control links and private replies; without it they fall back to chat or a hint).

The streamer's install ends on `/installed` (with web control on, the channel's secret is in its fragment), and the
control link opens `/control`. Those are pages of your bot's own site: point `webDist` at a built static site that has
them, or those addresses answer "Not found".

The bot reads its settings from the environment:

| Variable | What it is |
|---|---|
| `JOYSTICK_CLIENT_ID`, `JOYSTICK_CLIENT_SECRET` | From the bot's application page on Joystick |
| `PUBLIC_URL` | Where the bot is reachable. Set the application's redirect URL to `<PUBLIC_URL>/callback` |
| `PORT` | Port to listen on (default 3000) |
| `HOST` | Address to listen on: an address, or `localhost`, which means `127.0.0.1` (default: every interface). With the test routes on it is this machine only (`127.0.0.1` or `::1`), so they can't be reached through a container's published port |
| `DB_PATH` | The SQLite file (default `<slug>.sqlite`) |
| `MAX_REQUEST_BODY_BYTES` | Largest request body the web server reads, for every route including your own (default 65536) |
| `GATEWAY_CONNECTIONS` | `per-install` (default): one gateway connection per installed channel. `single`: one connection for the whole bot, as Joystick's docs describe. See "Connections" below before turning it on |
| `SEND_INTERVAL_MS`, `SEND_QUEUE_MAX` | Pacing of outgoing chat per channel (default one message per 2000 ms, 5 command replies waiting) |
| `API_REQUESTS_PER_MINUTE` | Web requests allowed per visitor (default 240) |
| `LOG_LEVEL` | The lowest level logged: `debug`, `info` (default), `warn` or `error`. `debug` adds a line for each routine success: every event received (its field names and value types, never values), tip handled, command run, message sent ([docs/telemetry.md](docs/telemetry.md#logs)) |
| `ENABLE_TEST_ROUTES` | `true` adds routes that fake tips and chat. The server then answers this machine only, and it is refused unless `PUBLIC_URL` is this machine (`localhost`, `127.0.0.1`, `::1`) or a `.localhost` or `.test` name |
| `JOYSTICK_API_URL`, `JOYSTICK_AUTHORIZE_URL`, `JOYSTICK_GATEWAY_URL`, `INSTALL_PATH`, `CALLBACK_PATH`, `INSTALLED_PAGE`, `HEALTH_PATH` | Joystick's addresses and the bot's own install and health paths ([docs/tuning.md](docs/tuning.md)) |

The bot keeps its data in one SQLite file. The SDK creates and updates its own tables there; a bot's own tables are
optional ([docs/migrations.md](docs/migrations.md)).

If the bot runs behind a proxy or CDN, set `clientIp` on the bot definition so the per-visitor rate limit counts
visitors and not the proxy (without it every visitor shares the proxy's one budget). There is a ready-made one for
CloudFront ([docs/site.md](docs/site.md)).

## Stopping

On SIGTERM or SIGINT the bot finishes what it is doing and exits by itself: by default handlers still running and
queued chat get 3 seconds, a token refresh Joystick hasn't answered gets up to 8, and your `onShutdown` up to 5
(`shutdownDrainMs`, `shutdownRefreshWaitMs`, `shutdownHookMs`). Give the process about 20 seconds before it is killed
(a container's stop grace period, a service's stop timeout). Killed sooner, it loses nothing that is stored: tips are
picked up again at the next start, and chat that was waiting to go out is sent then if it is less than two minutes old
(`outboxMaxWaitMs`).

## Connections

Joystick's docs say one gateway connection serves a whole application: every channel's events arrive on it, and
actions name the channel they are for. By default the SDK does not rely on that. It opens one connection per installed
channel, each with that channel's own token, and each handles and answers only its own channel. That is how bots built
on it have run in production, and Joystick does deliver every channel's events to every connection, so with many
installs each event arrives many times and is dropped all but once.

`GATEWAY_CONNECTIONS=single` uses one connection for the whole bot. One install's token carries it; every install's
tokens are still kept fresh, and REST calls still use each channel's own token. If the carrying install is removed, or
Joystick refuses its token, another install takes over.

Before using `single` in production, check two things on a test application, because Joystick's docs say them and this
SDK's tests only prove them against a stand-in: that chat sent for one channel over a connection opened with another
channel's token is really delivered, and that a channel installed while the connection is open gets its events without
a reconnect. Events arriving for every channel on one connection has been seen on the live service.

## Installing

The package is `@disorganizeddotnet/joysticktv-bot-sdk`, on GitHub Packages. That registry wants a token for every
install: tell Bun where the scope lives, in your bot's `bunfig.toml`, and put a token that can read packages in the
environment.

```toml
[install.scopes]
"@disorganizeddotnet" = { token = "$GITHUB_PACKAGES_TOKEN", url = "https://npm.pkg.github.com/" }
```

```sh
bun add @disorganizeddotnet/joysticktv-bot-sdk
```

On your own machine the token is a classic personal access token with `read:packages`. In GitHub Actions it is the
workflow's own `GITHUB_TOKEN` (with `packages: read`). The package is public, so any repository's token can read it.

The SDK expects these alongside it (Bun installs them for you; with automatic peer installs off, add them yourself):
`drizzle-orm`, `elysia`, `@opentelemetry/api` and `@openfeature/server-sdk`. A bot that uses the SDK's site pages
adds `astro` to its own dev dependencies (it builds the site; nothing at runtime needs it).

## Seeing what it does

Logs are JSON lines. Traces and metrics go through OpenTelemetry, errors through one `onError` hook, and feature flags
through OpenFeature: the SDK records, and your application decides where it goes
([docs/telemetry.md](docs/telemetry.md), [examples/with-otel](examples/with-otel)).

## Entry points

| Import | For |
|---|---|
| `@disorganizeddotnet/joysticktv-bot-sdk` | `createBot`, commands, types |
| `@disorganizeddotnet/joysticktv-bot-sdk/joystick` | Joystick's API on its own: OAuth, gateway, REST, events |
| `@disorganizeddotnet/joysticktv-bot-sdk/schema` | the SDK's tables, for your own queries |
| `@disorganizeddotnet/joysticktv-bot-sdk/testing` | the test harness |
| `@disorganizeddotnet/joysticktv-bot-sdk/telemetry` | `withSpan`, the logger, flag and error types |
| `@disorganizeddotnet/joysticktv-bot-sdk/commands`, `/settings`, `/types` | plain data a bot's web pages can import |
| `@disorganizeddotnet/joysticktv-bot-sdk/control-client` | a typed client for the control API, for a page or a program such as a Discord bot |
| `@disorganizeddotnet/joysticktv-bot-sdk/site/…` | optional Astro pages for a bot's site: front page, control page, installed, terms and privacy ([docs/site.md](docs/site.md)) |
| `@disorganizeddotnet/joysticktv-bot-sdk/cloudfront` | a ready-made `clientIp` for a bot behind CloudFront ([docs/site.md](docs/site.md)) |
| `@disorganizeddotnet/joysticktv-bot-sdk/static` | `staticSite`: the static-site server the bot uses for `webDist`, on its own |

## Testing a bot

`@disorganizeddotnet/joysticktv-bot-sdk/testing` builds a bot with an in-memory database, a fake clock and captured chat output, and lets a
test send it tips and chat messages. Nothing in a test reaches the network.

## Working on the SDK

```sh
bun install
scripts/checks.sh all    # everything CI runs
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout and the rules the tests hold.

## Security

See [SECURITY.md](SECURITY.md).
