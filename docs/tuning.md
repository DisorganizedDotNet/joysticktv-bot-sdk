# Tuning, messages and addresses

What the SDK does on a timer, limits by a number or says in words has a default, and a bot can change it.

## Tuning

`tuning` on the bot definition takes any of the values in `DEFAULT_TUNING` (src/runtime/tuning.ts, where each is
described): cooldowns and limits for commands, tip retries and leases, outgoing chat, live checks, token refresh,
gateway reconnects, shutdown waits, housekeeping and memory bounds. Values are per bot. A name that isn't one of them,
or a value that isn't a number of 0 or more, stops the bot at startup.

```ts
createBot({ ..., tuning: { tipRetryMs: [5_000, 60_000], helpChunkChars: 300, shutdownDrainMs: 5_000 } });
```

`rt.tuning` is what the bot ended up with.

## Messages

`messages` replaces any text the SDK shows: usage lines, help, the link whispers and their fallbacks, what control
actions answer (including why a setting was refused, `settings.errors`), the labels of the settings it adds, and the
plain-text bodies of the web server's own error answers (`web`: too many requests, internal error, not found). For a
bot's own voice, or another language.

```ts
createBot({
  ...,
  messages: {
    usage: ({ emoji, line }) => `${emoji} Uso: ${line}`,
    control: { paused: "En pausa.", resumed: "Activo de nuevo." },
    settings: { cooldownLabel: ({ trigger }) => `Espera de ${trigger} (segundos)` },
  },
});
```

`DEFAULT_MESSAGES` has every one. Two things are outside it: the control client (`createControlClient`) runs in a page
or another program, so its two fallback lines are its own `messages` option; and a request the web framework itself
rejects (a malformed body, say) gets that framework's answer.

## Addresses and paths

From the environment (or `config` in `createBot`'s options):

| Variable | Default |
|---|---|
| `JOYSTICK_API_URL` | `https://api.joystick.tv` |
| `JOYSTICK_AUTHORIZE_URL` | `https://joystick.tv/api/oauth/authorize` |
| `JOYSTICK_GATEWAY_URL` | `wss://api.joystick.tv/cable` |
| `INSTALL_PATH` | `/install` |
| `CALLBACK_PATH` | `/callback` (the redirect URL on the bot's Joystick application is `PUBLIC_URL` + this) |
| `INSTALLED_PAGE` | `/installed` |
| `HEALTH_PATH` | `/health` |

The control API's path, header and page are in `control.web` ([control.md](control.md)). Paths of the bot's own
pages that metrics and traces may name go in `pathGroups` (e.g. `["/overlay"]`); any other path is counted as `other`.
