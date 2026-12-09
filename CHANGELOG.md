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
