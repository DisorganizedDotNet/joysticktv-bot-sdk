# Telemetry

The SDK describes what a bot does as logs, traces and metrics, reports every error it catches, and can ask feature
flags. It sends none of it anywhere itself:

- **Logs** are JSON lines on stdout and stderr. Collect them with whatever collects your process's output.
- **Traces and metrics** go through the [OpenTelemetry](https://opentelemetry.io) API. They are recorded only when your
  application installs an OpenTelemetry SDK and an exporter.
- **Flags** go through [OpenFeature](https://openfeature.dev). Every flag is its default until your application sets a
  provider.

[`examples/with-otel`](../examples/with-otel) wires all of it up.

## Logs

One JSON object per line. `debug` and `info` go to stdout, `warn` and `error` to stderr.

| Level | What it means |
|---|---|
| `debug` | A routine success, one line each: an event received (with its field names and value types), a tip handled, a command run, a handler finished, a message or whisper sent |
| `info` | A rare success that changes state (an install added or started, a stream gone live, the bot started) or a recovery |
| `warn` | Something off that was handled or will be retried |
| `error` | A failure |

`LOG_LEVEL` sets the lowest level written; `info` by default. In a test, `testBot(make, { config: { logLevel: "debug" } })`.

Every line the SDK writes is named `group.thing_word`:

- **group**: the part of the SDK, one per source file: `bot`, `chat`, `cleanup`, `cloudfront`, `config`, `db`, `event`,
  `gateway`, `handler`, `install`, `link`, `live`, `outbox`, `send`, `tip`, `web`.
- **thing**: optional, when a group logs about more than one thing (`gateway.token_refreshed`).
- **word**: what happened, always one of `added`, `started`, `stopping`, `stopped`, `reported`, `connected`,
  `disconnected`, `received`, `sent`, `refreshed`, `removed`, `restored`, `changed`, `enabled`, `handled`, `recovered`,
  `refused`, `held`, `dropped`, `lost`, `retrying`, `timed_out`, `misconfigured`, `failed`.

Each word means one thing everywhere:

| Word | Means |
|---|---|
| `refused` | Joystick said no: an action, a token, a whisper |
| `held` | the bot chose not to, on purpose and safely: a link the asker may not have, a token it won't present again |
| `dropped` | let go on purpose: a blocked viewer's tip, a reply when too many are waiting |
| `lost` | gone by accident: a message that waited too long, a tip that couldn't be stored |
| `removed` | deleted with what it belonged to, or by the clean-up |
| `retrying` / `recovered` / `failed` | failed and will be tried again / was failing and works again (said once) / failed |

So `*.failed` finds every failure, and a `*_recovered` line says once that something which was failing works again.
The lists are exported as `LOG_GROUPS` and `LOG_WORDS` from `/telemetry`. A bot's own lines (`rt.log`) can use any
name.

## Turning it on

Set up OpenTelemetry **before** `createBot` runs: a meter created before a provider is set stays silent.

On Bun, three things differ from Node:

- Register a context manager yourself (`AsyncLocalStorageContextManager`), or spans won't follow work across `await`.
- Node's automatic instrumentation does not see Bun's `fetch`, SQLite or WebSocket. The SDK creates its own spans for
  what it does; add spans for your own work with `withSpan` from `@disorganizeddotnet/joysticktv-bot-sdk/telemetry`.
- Give the bot an `onShutdown` that flushes your exporters, or the last few seconds are lost when the process stops.

## Traces

| Span | When | Attributes |
|---|---|---|
| `joystick.event` | every event from Joystick | `joystick.event.type`, `joystick.channel.id`, `joystick.event.id` |
| `bot.handler` | a handler or command of yours runs | `bot.handler` (`onTip`, `command:<id>`, `control <action>`…), `joystick.channel.id` |
| `joystick.rest` | a call to Joystick's REST API | `http.request.method`, `joystick.rest.route`, `http.response.status_code` |
| `HTTP <method>` | a request to the bot's web server | `http.request.method`, `http.route.group`, `http.response.status_code` |

A handler's span is a child of its event's span, and REST calls made inside a handler are children of the handler.
A thrown error is recorded on its span. A feature flag asked inside a span is noted on it
(`feature_flag.evaluation`).

## Metrics

Every metric has a `bot` attribute (the bot's slug).

| Metric | Kind | Other attributes |
|---|---|---|
| `joystick.events.received` | counter | `type` |
| `joystick.events.duplicate` | counter | `type` |
| `joystick.events.unreadable` | counter | `type` |
| `bot.events.retried` | counter | `type` |
| `bot.events.abandoned` | counter | `type` |
| `bot.handler.duration` | histogram, seconds | `handler` |
| `bot.handler.errors` | counter | `handler` |
| `bot.commands` | counter | `verb` (the command's id, or `control:<action>`), `outcome` (`ran`, `bad_arguments`, `blocked`, `paused`, `not_allowed`, `cooldown`, `channel_limit`, `mod_limit`) |
| `joystick.installs` | gauge | |
| `joystick.gateway.connected` | gauge | |
| `joystick.gateway.disconnects` | counter | `code` |
| `joystick.gateway.refused_actions` | counter | |
| `bot.outbox.queued` | gauge | |
| `bot.outbox.dropped` | counter | `reason` (`stale`, `too_many_commands`, `too_many_tips`) |
| `joystick.rest.duration` | histogram, seconds | `method`, `route`, `status` |
| `joystick.token.refreshes` | counter | `result` (`ok`, `revoked`, `failed`) |
| `http.server.request.duration` | histogram, seconds | `method`, `group`, `status` |

`bot.events.abandoned`, `bot.outbox.dropped`, `joystick.gateway.refused_actions` and `joystick.token.refreshes` are
reported at zero from the start, so an alert on their increase sees the first one. The other counters appear with their
first count.

## Errors

`onError(err, { where, channelId })` on the bot definition is called with every error the SDK catches: a handler or
command that threw, a failed tick, a failed web request. The error has already been logged and recorded on its trace.
Send it to your error tracker there. The hook may be async. If it throws or its promise rejects, the bot carries on
and says so in the log (`handler.failed` with `where: "onError"`, at most once a minute).

## Flags

```ts
const on = await rt.flags.boolean("new-scoring", false, { channelId });
```

The channel is the flag's targeting key, so a provider can turn something on for one channel at a time.

## What is never recorded

No log line, span or metric carries a username, chat or tip text, a token or a control secret. Request paths and the
ids in REST paths are left out as well, because they can contain those. Channel ids appear in logs and traces, not in
metrics. Tests enforce this: they feed a bot named chat, tips and follows and search everything it emitted.

A thrown error's message *is* recorded, so never put viewer text in one. The SDK's own errors follow the rule: a
failed call to Joystick names the endpoint family and status, not the path or Joystick's answer (those stay on the
error object as `path` and `body`, for your code to read).
