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

`src/create-bot.ts` puts the pieces together. `test/layers.test.ts` fails if a file imports upward, if the Joystick
client imports any outside package, or if the entry points a web page imports (`types`, `commands`, `settings`) reach
server code.

## Rules that tests hold

- **Nothing a viewer typed, and no username, token or control secret, goes into a log line, span or metric.**
- **A schema change comes with its migration** (`bun run db:generate`), as a new file. Never edit a released one.
- **Commits here are authored as the project, not as a person.**

## What ships

`bun run build` writes `dist/`. Bun runs the TypeScript in `src/` directly; other tools get the built JavaScript, and
everyone type-checks against the built declarations. `scripts/checks.sh package` packs the SDK and uses it from a
separate project.
