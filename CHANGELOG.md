# Changelog

## 0.8.3

- The install callback opened twice (a reload, a double click) says the bot is installed instead of "Couldn't finish
  installing": the code is traded once, and a repeat within ten minutes gets the installed page without the control
  link. Logged as `install.repeat_handled` (info).

## 0.8.2

- An install code Joystick refuses (the callback page opened twice, an expired code, a made-up one) is logged as the
  warning `install.code_refused`, not the error `install.add_failed`. Every other failed install is still an error.
- `bot.events.abandoned`, `bot.outbox.dropped`, `joystick.gateway.refused_actions` and `joystick.token.refreshes` are
  reported at zero from the start: an alert on their increase missed the first one after a start.

## 0.8.1

- `overlaySize` may be a function of the channel, for an overlay whose looks (picked in a setting) differ in size:
  `ctx.sendOverlayLink()` whispers the size of that channel's look.

## 0.8.0

- `rt.tipsWaiting(channelId)`: tips taken in but not handled yet (waiting for the tipper's `!tip` line, or for a retry),
  so a bot with a payment deadline needn't read the SDK's pending-event rows and their payloads itself.

## 0.7.0

- `rt.installedChannels()`: every channel the bot is installed in, so a bot needn't read the install table itself.
- `rt.grantedScopes(channelId)`: the scopes the streamer granted (null when Joystick didn't say), for a bot asking for
  an optional scope (as `rt.canWhisper` does for whispers).

## 0.6.1

- Removing the bot ends the channel's stream before forgetting who was watching, so `onStreamEnd` still sees
  `rt.presence.here` (a bot counting watchers at the end counts them on an uninstall too).

## 0.6.0

- A start within `tuning.streamGraceMs` (15 minutes) of a stream's end resumes that stream: same number, no longer
  ended, and `onStreamStart` is called again with that number (after its `onStreamEnd`). Before, a dropped connection
  or an OBS restart began a new stream, so per-stream counts, limits and streaks counted one broadcast twice. A bot
  that keeps per-stream state should compare numbers to tell a resumed stream from a new one.

## 0.5.1

- `rt.presence.here(channel)` reads the channel's row once to leave out its owner, not once per viewer (a busy
  channel's tick made a lookup for everyone watching).

## 0.5.0

- **Presence: who is in each channel's stream right now** (`rt.presence.here(channel)`, `rt.presence.of(channel,
  user)`), kept by the SDK from Joystick's enter and leave events across restarts: `since` when they arrived (a second
  arrival keeps the first time), `lastSeenAt` their last sign (arriving, or chatting or tipping while here). Joystick
  sends no leave for viewers still there when a stream ends, so presence with no sign for `tuning.presenceStaleMs`
  (12 h) stops counting, and the clean-up clears it. `here` leaves out the channel's owner. `onPresence` gets `since`
  too (for a leave, how long they had been here). Bots were each keeping their own. New SDK table `viewer_presence`
  (migration 0005); a channel's presence goes when the bot is removed.
- **`rt.streams.forActivity(channel)`**: the stream that chat or a tip now belongs to: the one on, or the last one if
  it ended within `tuning.streamGraceMs` (15 min: goodbyes, messages in flight); null while offline.
- Presence is written on a best-effort basis: a busy database never stops a tip being taken in or a command running.

## 0.4.2

- **`rt.downtime()` is known from the moment the bot is created**, not only after `start()`: `from` when the last run was
  last seen alive, `to` when this one was created, null on the very first run. The bot decides what counts as a quick
  restart (`tuning.downtimeMs` is gone).
- **`testBot`'s `live(true | false)` acts as Joystick's stream status really does**: it starts or ends the stream
  (`onStreamStart`, `onStreamEnd`) and calls `onLiveStatus`, where it only set the flag. `advance()` records the bot as
  alive, as the running bot does every second, so a test of a restart sees its downtime.

## 0.4.1

- **The owner's name is learned from Joystick's older chat shape too.** `ChatMessage` names no streamer and only marks
  the streamer's own messages (`author.isStreamer`); the SDK already trusted that for permissions, and now also keeps the
  name from it (`rt.streamerName`, `rt.isStreamer`), which bots were doing themselves.
- **`testBot(make, { rest })`** answers the bot's calls to Joystick's REST API in tests (the channel its token carries,
  the method, the path under /api/v1 and the body), so a bot needs no test seam of its own.

## 0.4.0

What bots were building themselves, now in the SDK:

- **`/otel`: `startTelemetry({ serviceName })`** starts sending traces and metrics when the standard
  `OTEL_EXPORTER_OTLP_*` variables point somewhere, and returns `flush` for `onShutdown`. It replaces the copy of
  `telemetry.ts` every bot carried. Its start line is `telemetry.started`.
- **`rt.streamerName(channel)`**: the channel owner's name, as the SDK already learns it from chat (bots kept their own
  copy).
- **`rt.canWhisper(channel)`**: whether the install may whisper.
- **`rt.isPaused(channel)`** and **`onPauseChange(ctx, paused)`**, run when the streamer pauses or resumes the bot
  (once per change), for bots whose clocks should stand still while paused.
- **`rt.installEpoch(channel)`**: a short id that changes with every install or replaced secret, for overlays left
  open across a reinstall.
- **`rt.downtime()`**: how long the bot was down before this run (from when the last run was last seen alive), or
  null for a first run or a quick restart (`tuning.downtimeMs`, 5 s). The bot records it every second
  (`tuning.aliveEveryMs`) in a new SDK table, `sdk_meta` (migration 0004).

## 0.3.1

- **Chat goes out through Joystick's REST API, with each channel's own token.** 0.3.0 sent every channel's chat over
  the bot's one connection, and Joystick refuses that for every channel but the one whose token opened it ("channel_id
  must be the channel this token was installed on"): in a bot with several installs, chat in the other channels was
  lost. Now each queued message is posted with `POST /chat/messages` (a whisper with `/chat/whispers`) using its
  channel's token; the connection only brings events in. Chat no longer waits for the connection to be up.
- A message Joystick refuses or that fails is said as `send.message_lost` (`reason`: `refused` or `failed`).
  `send.mode_received` says once how Joystick reports posting chat (its undocumented `send_mode`).
- A gateway-only action (`moderation.unmute`) is sent only for the channel whose token opened the connection; for the
  others it returns false instead of being refused.

## 0.3.0

- **One connection to Joystick per bot, always.** Joystick's docs say one gateway connection serves a whole
  application; the SDK opened one per installed channel by default. Now every bot holds exactly one: every channel's
  events arrive on it and every channel's chat goes out over it, one install's token opens it, every install's tokens
  stay fresh, REST calls still use each channel's own token, and another install takes over if the carrying one is
  removed or refused. `GATEWAY_CONNECTIONS` and `config.gatewayConnections` are gone (there is nothing to choose), and so
  is `ownsEvent` from the runtime. An install whose token doesn't name its channel can't have its events told apart
  and is reported (`install.events_lost`).

## 0.2.7

- **The runtime is one module per part of the bot**, and each module logs under one name: `events`, `tips`, `chat`,
  `links`, `handlers`, `send`, `outbox`, `installs`, `live`, `cleanup`, `config` and `definition` (CONTRIBUTING.md). `createBot` only puts them together and starts and stops them. A test fails if a file logs under
  two names. Events, commands, tips and settings reach a bot as before.
- **Each log word means one thing** (`LOG_WORDS`, docs/telemetry.md): `refused` is Joystick saying no, the new `held`
  is the bot choosing not to, `dropped` is on purpose, `lost` is by accident. Names that changed:

| Was | Now |
|---|---|
| `control.link_sent` | `link.sent` |
| `control.link_refused` | `link.held` (web control off, the asker may not have it, no whisper permission), `link.refused` (Joystick refused the whisper) |
| `control.link_failed` | `link.failed` |
| `send.message_dropped` (no connection) | `send.message_lost` (`reason: "no_connection"`) |
| `outbox.message_dropped` (waited too long) | `send.message_lost` (`reason: "stale"`) |
| — | `send.message_dropped` (`debug`: too many waiting) |
| `gateway.token_refresh_refused` | `gateway.token_refresh_held` |
| `gateway.token_save_refused` | `gateway.token_save_held` |
| `gateway.connection_changed` | `install.connection_changed` |
| `install.events_dropped` | `install.events_lost` |
| `event.handler_misconfigured` | `tip.handler_misconfigured` |

  `config.test_routes_enabled` is said when the bot starts.
- **`onTick`, `onUninstall` and `onShutdown` failures are handled like every other handler's:** counted in the
  heartbeat's `handler_errors` and the `bot.handler.errors` metric, and `onShutdown`'s is passed to `onError` too.
- **Security:**
  - Every answer carries `x-content-type-options: nosniff`.
  - The installed page and the control page, which show a channel's control link, are never cached (`no-store`), send
    no referrer, and can't be shown in another site's frame (`x-frame-options: DENY`, `frame-ancestors 'none'`).
  - A token answer from Joystick without both an access token and a refresh token is refused: it was stored, replacing
    a working install's tokens with nothing. An expiry that can't be read counts as now (refreshed early, never late).
- `openDb` takes the bot's logger and reports an existing database file other users can read.

## 0.2.6

- **Log levels and `LOG_LEVEL`.** A new `debug` level, below `info`, for routine successes: every event received
  (with its field names and value types, never values), each tip handled, command run, handler finished and message or
  whisper sent. `LOG_LEVEL` sets the lowest level written (`info` by default; `config.logLevel` in code). `Logger` has a
  `debug` method; a logger passed in without one has its debug lines skipped.
- **Every SDK log is named `group.thing_word`**, the word always one of a fixed set, so `*.failed` finds every failure
  (docs/telemetry.md). Names that changed (a Grafana query or alert matching an old name needs the new one):

| Was | Now |
|---|---|
| `bot.listening` | `bot.started` |
| `bot.start` | `bot.installs_started` |
| `bot.heartbeat` | `bot.reported` |
| `bot.exit` | `bot.stopped` |
| `bot.stopping_unfinished` | `bot.work_lost`, `bot.token_refresh_lost` |
| `bot.shutdown_hook_failed`, `tick.failed`, `error_hook.failed` | `handler.failed` (with `where`) |
| `pending.removed` | `tip.removed` |
| `pending.pruned` | `cleanup.tips_removed` |
| `pending.unhandled` | `event.handler_misconfigured` |
| `housekeeping.failed` | `cleanup.failed` |
| `event.shape` | `event.received` (`debug`, every event) |
| `tip.intake_failed` | `tip.store_retrying` |
| `tip.intake_failing` | `tip.store_failed` |
| `tip.bookkeeping_failed` | `tip.record_failed` |
| `tip.abandoned` | `tip.handling_failed` |
| `tip.late_result` | `tip.result_timed_out` |
| `tip.handler_slow` | `tip.handler_timed_out` |
| `tip.not_started` | `tip.start_retrying` |
| `tip.retry_scheduled` | `tip.retrying` |
| `tip.retry_waiting` | `tip.db_busy_retrying` |
| `tip.retry_failed` (the scan) | `tip.retry_scan_failed` |
| `tip.typed_message` | `tip.message_received` (`debug`) |
| `tip.typed_message_lost` | `tip.message_lost` |
| `tip.typed_line_unpaired` | `tip.line_dropped` |
| `tip.unreadable` | `tip.read_failed` |
| `tip.dropped_blocked` | `tip.dropped` |
| `chat.visibility` | `chat.private_received` (`debug`) |
| `channel.streamer_save_failed` | `chat.streamer_save_failed` |
| `send.dropped_no_gateway` | `send.message_dropped` |
| `send.failed` | `send.queue_failed` |
| `whisper.failed` | `send.whisper_failed` |
| `outbox.dropped_stale` | `outbox.message_dropped` |
| `link.sent` | `control.link_sent`, `control.link_refused`, `control.link_failed` |
| `install.failed` | `install.add_failed` |
| `install.introspect_failed` | `install.validity_check_failed` |
| `install.revoked` | `install.revocation_received` |
| `gateway.no_channel` | `install.events_dropped` |
| `gateway.carrier` | `gateway.connection_changed` |
| `gateway.error` | `gateway.action_refused` |
| `gateway.handler_failed` | `gateway.delivery_failed` |
| `gateway.unexpected` | `gateway.cleanup_failed`, `gateway.close_failed` |
| `gateway.stale` | `gateway.connection_timed_out` |
| `gateway.unauthorized` | `gateway.auth_refused` |
| `gateway.subscription_rejected` | `gateway.subscription_refused` |
| `gateway.server_disconnect` | `gateway.disconnect_received` |
| `gateway.refresh_held` | `gateway.token_refresh_refused` |
| `gateway.refresh_token_rejected` | `gateway.refresh_token_refused` |
| `gateway.token_store_mismatch` | `gateway.token_save_refused` |
| `gateway.token_saved` | `gateway.token_save_recovered` |
| `live.status` | `live.changed` |
| `http.error` | `web.request_failed` |
| `web.client_ip` | `web.client_ip_misconfigured` |
| `cloudfront.ranges` | `cloudfront.ranges_refreshed` |
| `db.permissions` | `db.permissions_misconfigured` |
| `config.missing_credentials` | `config.credentials_misconfigured` |
| `config.test_routes` | `config.test_routes_enabled` |

- **New lines when things go well:** `install.started` (an install's connection started), `outbox.restored` (messages
  waiting from before a restart were picked up), `control.link_sent`, and at `debug` the routine successes above.
- **Recoveries are said once:** `tip.store_recovered`, `tip.db_busy_recovered`, `live.check_recovered`,
  `outbox.journal_recovered`, alongside `gateway.token_save_recovered`.
- `LOG_RAW_TIPS` (`logRawTips`) has no effect: every event is logged at `debug` as `event.received`.

## 0.2.5

- The terms page says the bot only sees that a tip happened and never receives or holds tokens or money.

## 0.2.4

- `astro` is no longer a peer dependency. As one (even optional), a production install of a bot brought Astro and
  its build tools into the bot's image, about 240 MB of them. A bot that uses the site pages has `astro` in its own
  dev dependencies, which is all building its site needs.

## 0.2.3

- **Site pages** (`/site/…`, optional, Astro): the front page, control page, installed page, terms and privacy, the
  page layout and the styles a bot's site is built from, so a bot no longer carries its own copy. Each takes `site`:
  the operator's own links and tip jar. See docs/site.md. `astro` is an optional peer dependency.
- **`/cloudfront`**: `visitorIp`, a `clientIp` for a bot behind CloudFront and a reverse proxy, and
  `keepCloudFrontRangesFresh`, which keeps CloudFront's address list current from AWS's published one.

## 0.2.2

- **The channel's owner is only who Joystick names as its streamer.** Joystick's `streamer` badge doesn't mean "owns
  this channel": a streamer chatting in someone else's channel carries it too, and was given the owner's and mods'
  commands, chat control and the control link there. `chat.roles.streamer` is now true only when the author is the
  streamer named on the message; with none named, nobody is the owner, and `chat.streamer` is no longer guessed from
  the badge.
- **`typedTipMessages`**: what a viewer types after `!tip <amount>` isn't in Joystick's tip event. A bot that sets it
  gets the text as `tip.message`, paired from the viewer's own chat line (same channel, viewer and amount, within
  `typedTipWaitMs`, either order). A tip waiting for its line is stored, so a restart doesn't lose it.
- **A setting of the wrong kind is refused.** Saving text where a number goes, a number where text goes, or a choice
  that isn't offered used to save the default and answer "Saved."; each now answers why, and nothing is saved.
  `settingsError` takes the wording as a third argument.
- **A control action never rejects.** A failure before the action ran (a busy database) rejected `rt.control.run` and
  the chat transport; it now answers `failed` like any other. A whispered reply that can't be queued is reported, not
  left as an unhandled rejection.
- **More texts are the bot's**: `messages.control.usage`, `messages.settings.errors` and `messages.web`; the control
  client takes `messages`. The docs no longer say every text is.
- Removed code nothing reached (an `unknownLink` branch in the web server, `parseChatArgs`), and `help` from
  `CommandOutcome` (never recorded). The SDK's schema object now lists `outgoing_messages` too.

## 0.2.1

- A bot's control actions no longer widen its settings' type: `ctx.settings` and `rt.settingsFor` keep the bot's own
  setting types when `control.actions` is given.

## 0.2.0

Breaking. The SDK is the interface to Joystick; what a bot's commands are, and how its streamer reaches it, are the
bot's.

- **Commands are the bot's own.** Each has a `trigger` (any words starting with a command character: `!points`,
  `!points board`, `?q`; the longest match wins) and an explicit `reply` (`"chat"` or `"whisper"`). There are no built-in
  commands: `ctx.help()`, `ctx.sendOverlayLink()` and `ctx.sendControlLink()` are helpers a bot offers under its own
  commands. `onUnmatched` names a command for messages that start with a command word but match nothing; without it
  they're ignored, and words after a command that takes none are chat. `whilePaused` lets a command run while paused.
  `wordCommands(word, verbs)` keeps the `!word verb` layout. `info.command` is gone. Handler and metric names are the
  command ids (`command:<id>`).
- **Control is optional and modular** (`control` on the definition). One core of actions (`view`, `settings.set`,
  `pause`, `resume`, `block`, `unblock`, `access.replace`, and the bot's own via `action()`), reached over the web
  (`control.web`: `GET /api/control`, `POST /api/control/actions/<id>`, secret in a header; path, header and page
  settable), in chat (`control.chat`: `<trigger> <action> [args]`), or in process (`rt.control.run`, for a Discord bot
  in the same program). `createControlClient` (`/control-client`) is a typed client for pages and programs. Without
  `control` there are no control routes, no control link and no `modsGetControlLink` setting. The old
  `/api/control/:secret/...` routes, `controlRoutes`, `rt.controlUrl` and `rt.controlChannel` are gone; the installed
  redirect carries `k=` only with web control on.
- **Nothing fixed in code.** `tuning` (any of `DEFAULT_TUNING`: timings, limits, retries, memory bounds) and
  `messages` (any of `DEFAULT_MESSAGES`: every text the SDK says or labels) per bot. Joystick's addresses and the
  bot's install, callback, installed and health paths come from config (`JOYSTICK_API_URL`, `JOYSTICK_AUTHORIZE_URL`,
  `JOYSTICK_GATEWAY_URL`, `INSTALL_PATH`, `CALLBACK_PATH`, `INSTALLED_PAGE`, `HEALTH_PATH`). `pathGroups` names the
  bot's own paths for metrics. `SAME_STREAM_MS` and `STATUS_LAG_MS` are no longer exported (`sameStreamMs`,
  `statusLagMs`).
- `commandDocs(spec, extra)` takes the spec only; rows' `who` and `reply` are the raw values.

## 0.1.5

Nothing kept for old setups:

- The control page is served at `/control` only (links are `/control#k=<secret>`); `/control/<secret>` is no longer a
  page.
- The SDK no longer adopts SDK tables made by a bot's own migrations before the SDK shipped its own, nor checks such
  tables for missing columns. Its first migration creates its tables plainly.

## 0.1.4

- Stream sessions: each channel's streams, numbered from 1, kept in the database (`stream_sessions`, migration
  `0003_stream_sessions`). `rt.streams.current(channelId)` is the stream on now (or the last one); `onStreamStart` and
  `onStreamEnd` run once per stream. Opened and closed by Joystick's start and end events, and by its stream status
  for a start or end the bot missed. A second start within 10 minutes is the same stream; a "live" status within 10
  minutes of an end event is taken as lagging, not a new stream; a start long after the open stream began ends that
  one first. Removing the bot ends the channel's stream. A restart mid-stream carries on in the same stream.
- `rt.isStreamer(channelId, username)`: whether a username is the channel's owner, as chat names them.

## 0.1.3

- MIT licence.

## 0.1.2

- A `color` setting type: a colour picker on the control page, stored as `#rrggbb` in lower case. A value that isn't
  one is refused when saving (with a message), a bad stored value falls back to the default, and a default that isn't
  written that way stops the bot at startup. `hexColor` is exported for bots that check colours themselves.

## 0.1.1

Durable outgoing chat, and one connection for the whole bot:

- Chat and whispers waiting to go out are recorded in `outgoing_messages` and deleted in the instant before they are
  sent. A restart sends what was waiting if it is under two minutes old. Sending stays at most once. What a non-async
  `onTip` says is recorded in the handler's own transaction. Migration `0002_outgoing_messages`.
- `GATEWAY_CONNECTIONS=single`: one gateway connection for the whole bot, carried by one install's token, with
  another install taking over if that one is removed or refused. Off by default.
- In the default mode, any connection may deliver a channel's `uninstalled` event (the channel's own may be down).
- A message is only sent if its record still holds that very message (row ids come round again after a rollback).
  Text said inside a transaction the handler itself rolled back is no longer sent.

## 0.1.0

First version as its own package, published to GitHub Packages as `@disorganizeddotnet/joysticktv-bot-sdk`.

- Joystick: OAuth installs with token refresh, inspection and revocation; the gateway connection; one typed method per
  REST endpoint; parsers for every event Joystick sends, including ones its docs don't list (`uninstalled`,
  `edit_message`, tip goals, drop-ins).
- Runtime: `!word verb` commands with roles, cooldowns and limits; tips, chat, edits, presence and stream events,
  deduplicated by event id; paced outgoing chat; live status; per-channel settings.
- Web: the install pages, a streamer control API behind a secret link, a static site, per-visitor rate limiting.
- Storage: one SQLite file per bot. The SDK migrates its own tables; a bot's migrations are its own and optional.
- Telemetry: JSON logs, OpenTelemetry traces and metrics, an error hook, OpenFeature flags.
- Testing: an in-memory bot with a fake clock and captured chat.

After an audit (four independent reviews and an end-to-end run against a fake Joystick):

- Tips are stored before they are handled, handled all-or-nothing, and retried when handling fails.
- A gateway never holds two sockets; a rejected subscription reconnects; refreshed tokens are always kept; an install
  is deleted only when Joystick confirms both of its tokens are dead.
- Request bodies are capped; Joystick errors no longer carry paths or answers into logs; an error hook can't end the
  process; declined whispers fall back; the test routes refuse a public address; the rate limiter is bounded.
- `drizzle-orm`, `elysia`, `@opentelemetry/api` and `@openfeature/server-sdk` are peer dependencies.

After a second review, of the fixes themselves:

- A pending tip has one owner at a time, across processes: a retry must win a compare-and-set on the row. Runs are
  counted when they start. `tipRetries`, `tip.attempt` and `tip.receivedAt` are new.
- The atomic section takes the write lock at the start; a handler using another connection fails loudly instead of
  counting a tip on every retry. A tip the database can't store is held and retried, not dropped.
- Refreshed tokens are stored against what the store really holds, and a refresh in flight is waited for at
  shutdown. A refused refresh token is presented once.
- The test routes are served on the loopback interface only; an existing database keeps its file permissions; a
  full rate-limit table counts newcomers by network.

After a third review, of those fixes:

- Recording a tip's outcome can no longer end the process; what a run records is tied to that run; tips held in
  memory survive a partly failed pass; a run that never reached the handler isn't counted.
- An install is removed only when Joystick has refused its refresh token and says its access token is dead: never on
  a 401 or a 4401 alone. A refresh whose answer never arrived is checked before the token is presented again.
- A stopping bot waits up to 8 seconds for a refresh in flight. `HOST` sets the listening address.
- Giving up on a tip is tied to the run, like everything else a run records, and is logged once. A retry pass ends
  at the first sign of a locked database, not after waiting on every row. A tip that can't be stored for another
  reason doesn't hold up the ones behind it; a repeat of a tip already given up on is a duplicate. Tips held in
  memory for a removed channel are dropped first. A log sink that returns a rejecting promise can't end the process.
- Joystick not vouching for a refresh token (token introspection, which its docs only show for access tokens) is
  never by itself a reason to give an install up: while the access token works nothing is presented, and once it
  is dead Joystick's own answer to the refresh decides.
- A failed refresh is followed by a growing wait (15 seconds to 5 minutes) and is dealt with once however many
  callers shared it. A stopped connection starts no refresh; a connection waiting on a refresh to start doesn't
  start after a stop.
- `HOST=localhost` listens on 127.0.0.1, and the start line says where the bot listens. A database readable by its
  group only no longer warns. A `clientIp` that doesn't return text is pointed out once.
- An error answer from token introspection (whatever it says) is never taken as a refused token and can't leave an
  install waiting for ever: an access token past its own expiry isn't asked about. Nothing is presented by a
  connection stopped while it was asking; a stopped connection still hands out a token that is merely due.
- Tips held in memory are counted in the heartbeat (`tips_held`), and one that can't be stored is said every minute.
