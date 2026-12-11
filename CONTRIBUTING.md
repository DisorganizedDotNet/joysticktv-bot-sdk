# Working on the SDK

```sh
bun install
scripts/checks.sh all    # everything CI runs
```

`scripts/checks.sh tests typecheck` needs only Bun. The scanners and the example checks need Docker and curl.

## Layout

| Folder | Holds | May import |
|---|---|---|
| `src/telemetry` | logs, traces, metrics, the error hook, flags | nothing else in `src` |
| `src/joystick` | Joystick's API: OAuth, gateway, REST, events | `telemetry` |
| `src/storage` | SQLite: schema, migrations, queries | `telemetry` |
| `src/runtime` | turning events into bot calls | `joystick`, `storage`, `telemetry` |
| `src/web` | the HTTP surface | everything above |
| `src/testing` | the harness bot authors use | everything |
| `src/site` | optional Astro pages for a bot's site, and their browser scripts | types and the control client only (it runs in a page) |

`src/create-bot.ts` puts the pieces together and starts and stops them. In `src/runtime`, each part of a running bot is
its own module:

| Module | Does | Logs as |
|---|---|---|
| `events` | every event, routed to the part that handles it; one trace per event | `event.*` |
| `tips` | the money path: tips stored before their handler runs, retried, typed tip messages | `tip.*` |
| `chat` | chat and commands, through every protection | `chat.*` |
| `links` | the control and overlay links, sent only by whisper | `link.*` |
| `handlers` | runs the bot's own code: spans, timing, errors | `handler.*` |
| `send` | what the bot says: queued, held back until a transaction commits, sent, or not sent | `send.*` |
| `outbox` | each channel's paced queue and its journal | `outbox.*` |
| `installs` | the bot's one Joystick connection, and every install's tokens | `install.*` |
| `live` | whether each channel is live | `live.*` |
| `cleanup` | the hourly clean-up | `cleanup.*` |
| `config`, `definition` | the bot's settings and definition, checked at start | `config.*` |

A file logs under one group, declared once with `sdkLog(log, "<group>")`; `test/telemetry/log-names.test.ts` fails if a
file logs under two, or if a name isn't `group.thing_word` with a word from `LOG_WORDS`. Each word means one thing
(see `LOG_WORDS` in `src/telemetry/log.ts`): `refused` is Joystick saying no, `held` the bot choosing not to, `dropped`
let go on purpose, `lost` gone by accident.

`test/layers.test.ts` fails if a file imports upward, if the Joystick client imports any outside package, or if the
entry points a web page imports (`types`, `commands`, `settings`) reach server code.

## Rules that tests hold

- **Nothing a viewer typed, and no username, token or control secret, goes into a log line, span or metric.**
- **A schema change comes with its migration** (`bun run db:generate`), as a new file. Never edit a released one.
- **Commits here are authored as the project, not as a person.**

## What ships

`bun run build` writes `dist/`. Bun runs the TypeScript in `src/` directly; other tools get the built JavaScript, and
everyone type-checks against the built declarations. `scripts/checks.sh package` packs the SDK and uses it from a
separate project.

## Releasing

Versions follow [semantic versioning](https://semver.org). While the version starts with 0, a minor bump may break
things and the changelog says so.

1. In a pull request: set `version` in `package.json`, and give that version its section in `CHANGELOG.md`.
2. After it is merged, tag that commit on `main` as `v<version>` and push the tag.
3. The Release workflow checks that the tag matches `package.json` and is on `main`, runs the tests and the package
   check, and publishes to GitHub Packages. A version can be published once; to fix a release, release the next one.
