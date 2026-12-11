# The database and migrations

A bot has one SQLite file. The SDK keeps seven tables in it (`installs`, `channel_settings`, `blocked_users`,
`seen_events`, `pending_events`, `outgoing_messages`, `stream_sessions`) and a bot may add its own. The file is created readable by the bot's own user only:
it holds every streamer's tokens.

## The SDK's tables

The SDK creates and updates its own tables when the bot starts. Its migrations ship in the package and are recorded in
`__sdk_migrations`. Upgrading the SDK is a version bump: there is nothing to generate.

## A bot's own tables

Define them with [Drizzle](https://orm.drizzle.team), generate migrations with Drizzle Kit, and pass the folder:

```ts
createBot({ schema: { scores }, migrationsFolder: `${import.meta.dir}/../drizzle`, … });
```

They run after the SDK's and are recorded in Drizzle's own table, so neither set can make Drizzle skip the other.
Your Drizzle Kit config should list only your own tables. To query the SDK's, import them from
`@disorganizeddotnet/joysticktv-bot-sdk/schema`. A bot with no tables of its own leaves `migrationsFolder` out.

## Chat that is waiting to go out

Chat messages and whispers the bot has queued are also written to `outgoing_messages`, and deleted in the instant
before they are sent. A bot that stops (a deploy, a crash) sends what was waiting after it starts again, if that is
still less than two minutes old; older rows are deleted unsent.

- **Sending is at most once.** Joystick doesn't acknowledge chat, so a message is never sent again on a guess. The one
  message being sent at the moment of a crash can be lost; nothing is ever said twice.
- **What a non-async `onTip` says is saved with what it wrote.** The row is written inside the handler's
  transaction: the tip is counted and its thank-you is waiting, or neither.
- **What is stored:** the channel, the text, and a whisper's recipient, for two minutes at most. Text can name viewers
  and a whisper can carry a control link, which is why nothing older is kept. Rows for a channel go when the bot is
  removed from it.
- **If the database can't take a row** (it is locked), the message waits in memory instead and is still sent; the SDK
  logs `outbox.journal_failed` once.

## Tips are never dropped

A tip is written to `pending_events` before your `onTip` runs and removed when it has finished.

- **If `onTip` doesn't return a promise**, it runs in one database transaction, and the chat it queues with `say` or
  `reply` is held back until that commits. If it throws, nothing it wrote is kept and nothing it said goes out, so it
  is safe to run again. Your own `db.transaction` nests inside it.
- **Write through `bot.db`.** The transaction holds the database's write lock while your handler runs. A write through
  another connection to the same file fails ("database is locked"), and so does a handler that issues its own raw
  `BEGIN`.
- **If `onTip` is async**, it can't be made atomic. Write it so that running it twice for one tip does no harm. That
  can happen after a failure, after a restart, when one run takes longer than two minutes, or when a run couldn't
  renew its hold on the tip for 30 seconds (the database was locked or the process stalled) and another copy of the
  bot took it. The SDK logs `tip.late_result` when a run reports after another has taken over.
- **What a second run can't undo:** anything outside the bot's database and its chat queue, such as a whisper already
  sent or a value changed only in memory. `tip.attempt` is 1 on the first run and higher on a later one, so a handler
  can skip what must not be repeated. `tip.receivedAt` says when the tip arrived.
- **A tip whose handler fails** is run again after 2 seconds, 10 seconds, 1 minute, 5 minutes and 15 minutes. After
  that the SDK logs `tip.handling_failed` with the event id and amount, calls `onError`, and keeps the row for 30 days.
  `tipRetries: 0` on the bot definition is for a handler that must never run twice for one tip. A run is counted
  before it starts, so the price of "never twice" is that a tip whose only run may have started and then never
  reported back (the process stopped at that moment) is given up on, not run again: it is logged and kept, not
  counted.
- **A handler that never finishes** holds its tip for two minutes, then the tip is started again; every start counts
  towards the limit.
- **Typed tip messages.** What a viewer types after `!tip <amount>` is not in Joystick's tip event, only in their own
  chat line. A bot that sets `typedTipMessages: true` gets it as `tip.message`: a tip that arrives without a message is
  stored and held for up to 5 seconds (`typedTipWaitMs`) for the tipper's `!tip <amount> <message>` line (same channel,
  viewer and amount; either may arrive first), then handled without one. A restart during the wait doesn't lose the
  tip: it is handled, without the message, once the bot is back. Tip-menu purchases carry their item's title and never
  wait.
- **Several copies of a bot on one database** (during an overlapping restart, or by mistake) each take different tips:
  a tip is run by one of them at a time.
- **A tip taken in just before the process stopped** is run when it starts again. If the database can't store a tip
  when it arrives, the tip is held in memory, logged with its id and amount (`tip.store_retrying`), and stored a second
  later; that one case does not survive a restart.
