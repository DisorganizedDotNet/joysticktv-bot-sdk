# Changelog

## Unreleased

First version as its own package.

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
