# Control

Control is what a streamer, and where they allow it their mods, can do to the bot in their channel: change settings,
pause it, block viewers, and whatever actions the bot adds. It is optional, and so is each way of reaching it.

The core is a set of actions. Transports expose them:

- **Web**: an HTTP API with the channel's secret in a header. For the bot's own control page, or any HTTP client.
- **Chat**: actions as commands, such as `!dares pause` or `!dares approve 3`.
- **In process**: `rt.control.run(...)`, for code running alongside the bot, such as a Discord bot.

The SDK serves no control page. A bot builds its own (or none) on top of the web API.

## Turning it on

```ts
import { action, number } from "@disorganizeddotnet/joysticktv-bot-sdk";

createBot({
  ...,
  control: {
    web: true,                       // or { path, header, page }
    chat: { trigger: "!dares" },     // or leave out
    actions: {
      approve: action({
        what: "Approves a dare",
        args: [number("dare")],
        who: "mods",
        run: (ctx, { dare }) => (approve(ctx.channelId, dare), { ok: true, message: `Dare ${dare} approved.` }),
      }),
    },
    who: { block: "mods" },          // let mods block viewers too
  },
});
```

The SDK's own actions are `view`, `settings.set`, `pause`, `resume`, `block`, `unblock` and, with web control on,
`access.replace`. Each action is for the streamer unless it says `who: "mods"` (or `control.who` says so). An action
answers `{ ok: true, message?, data? }` or `{ ok: false, message, code }`, where `code` is `not_found`, `not_allowed`,
`bad_arguments` or `failed`. A bot's action that throws answers `failed`; the error goes to the logs and `onError`.

With no `control` at all, none of this exists: no routes, no chat commands, no control link.

## Web

| | |
|---|---|
| `GET /api/control` | The channel's view: settings and their values, paused, blocked viewers, links, actions |
| `POST /api/control/actions/<id>` | Runs an action. Body: `{ "args": { ... } }` |

Both take the channel's secret in the `x-control-secret` header and are never cached. The path, the header and the
page the access link opens (`/control#k=<secret>`) are all settable in `control.web`. The streamer gets the link on the
install page and, if the bot offers it, by whisper (`ctx.sendControlLink()`). `access.replace` makes a new secret and
kills the old link.

A typed client works in a page or in any program:

```ts
import { createControlClient } from "@disorganizeddotnet/joysticktv-bot-sdk/control-client";
import type { actions } from "../bot"; // the bot's own actions, for typing

const control = createControlClient<typeof actions>({ secret });
const view = await control.view();
await control.run("approve", { dare: 3 });
await control.run("settings.set", { values: { cooldown: 30 } });
```

## Chat

With `control.chat`, each action becomes `<trigger> <word> [args]`. The SDK's are `pause`, `resume`, `block <user>`,
`unblock <user>` and `set <setting> <value>` (`set loud on`, `set cooldown:say 30`). `chat.actions` picks which
actions chat offers and `chat.names` renames them. They work while the bot is paused, and their triggers may not
clash with the bot's commands.

## A Discord bot

A Discord bot reaches control in one of two ways.

**Over the web**, from anywhere, with a channel's secret (the streamer pastes their control link into it once):

```ts
const control = createControlClient({ baseUrl: "https://dares.example", secret: secretFor(guildId) });
const r = await control.run("pause");
await interaction.reply(r.message ?? "Done.");
```

**In process**, when the Discord bot runs in the same program as the Joystick bot. It decides who is acting, from its
own idea of roles, and the action's `who` is still checked. Arguments are checked as they are from the web (text such
as `"30"` or `"on"` is accepted for number and switch settings):

```ts
const bot = createBot({ ... });
discord.on("interactionCreate", async (i) => {
  const actor = { role: isOwner(i) ? "streamer" : "mod", name: i.user.username, via: "discord" } as const;
  const args = Object.fromEntries(i.options.data.map((o) => [o.name, o.value]));
  const r = await bot.rt.control.run(channelFor(i.guildId), actor, i.commandName, args);
  await i.reply(r.message ?? "Done.");
});
```

`bot.rt.control.actions()` lists every action with its arguments, so the Discord bot can register its slash commands
from it.
