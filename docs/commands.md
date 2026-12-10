# Commands

A bot's commands are its own: what starts each one, who may run it, where its answer goes, and what it does. The SDK
matches messages to them, checks roles, cooldowns and limits, parses arguments, and calls the handler. It adds no
commands of its own.

## Defining them

```ts
import { defineCommands, number, text } from "@disorganizeddotnet/joysticktv-bot-sdk";

const commands = defineCommands(
  {
    balance: { trigger: "!points", what: "Your balance", reply: "whisper" },
    board: { trigger: "!points board", what: "Top five", reply: "chat", channelCooldown: 30 },
    redeem: { trigger: "!redeem", what: "Spends points", args: [number("item")], reply: "chat", cooldown: 5 },
    help: { trigger: "!points help", what: "Lists the commands", reply: "whisper", whilePaused: true },
  },
  { onUnmatched: "help" },
);
```

Each command has:

| Field | |
|---|---|
| `trigger` | One or more words, the first starting with a command character (`!points`, `!points board`, `?q`). Matched case-insensitively at the start of a message; the longest match wins. |
| `what` | One line, for help and the commands table. |
| `reply` | `"chat"` or `"whisper"`: where `ctx.reply` goes. Required. A whisper that can't be sent falls back to chat. |
| `args` | Typed arguments (`number`, `amount`, `length`, `percent`, `user`, `word`, `text`, `optional(...)`). A `text` argument comes last. Arguments that don't fit get the usage line, whispered. |
| `who` | `"everyone"` (default), `"subscribers"`, `"mods"` (the streamer too) or `"streamer"`. |
| `cooldown` | Seconds per viewer. The streamer can change it when control is on. Mods are exempt. |
| `channelCooldown` | Seconds for the whole channel. Not for whispered commands. |
| `channelLimit` | `false` to leave the command out of the channel's commands-per-minute limit. |
| `whilePaused` | Runs, and answers, while the streamer has paused the bot (for help and links). |

`onUnmatched` names a command to run when a message starts with one of the bot's command words but matches nothing,
or has words after a command that takes none. Without it such messages are ignored, and words after a command that
takes none are treated as chat (`!lurk back later` runs `!lurk`).

## The `!word verb` layout

`wordCommands` builds the same thing for bots whose commands all start with one word. The verb `""` is the bare word;
its id is `bare` unless `bareId` says otherwise.

```ts
const commands = wordCommands(
  "points",
  {
    "": { what: "Your balance", reply: "whisper" },
    board: { what: "Top five", reply: "chat" },
    help: { what: "Lists the commands", reply: "whisper", whilePaused: true },
  },
  { bareId: "balance", onUnmatched: "help" },
);
```

## Handlers

One per command id, typed by its arguments:

```ts
handlers: {
  balance: (ctx) => ctx.reply(`${points(ctx.user.username)} points`),
  redeem: (ctx, { item }) => ...,
  help: (ctx) => ctx.help(),
}
```

`ctx` also has `fail(text)` (always whispered), `help()` (the commands this person can use, after the bot's `about`),
`sendOverlayLink()` and `sendControlLink()` (whispered to the streamer and mods only; see [control.md](control.md)).
Help, the overlay link and the control link are things a bot offers if it wants them, under whatever trigger it likes.

## The commands table

`commandDocs(commands, extra)` gives one row per command (`usage`, `who`, `reply`, `what`) for a bot's landing page.
`who` and `reply` are the raw values, so the page words them as it likes.
