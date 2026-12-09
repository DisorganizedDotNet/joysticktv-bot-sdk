# The database and migrations

A bot has one SQLite file. The SDK keeps four tables in it (`installs`, `channel_settings`, `blocked_users`,
`seen_events`) and a bot may add its own.

## The SDK's tables

The SDK creates and updates its own tables when the bot starts. Its migrations ship in the package and are recorded in
`__sdk_migrations`. Upgrading the SDK is a version bump: there is nothing to generate.

## A bot's own tables

Define them with [Drizzle](https://orm.drizzle.team), generate migrations with Drizzle Kit, and pass the folder:

```ts
createBot({ schema: { scores }, migrationsFolder: new URL("../drizzle", import.meta.url).pathname, … });
```

They run after the SDK's and are recorded in Drizzle's own table, so neither set can make Drizzle skip the other.
Your Drizzle Kit config should list only your own tables. To query the SDK's, import them from
`joysticktv-bot-sdk/schema`. A bot with no tables of its own leaves `migrationsFolder` out.

## A database from before the SDK had its own migrations

If a bot's own migrations created the SDK's tables, the SDK adopts them as they are, data included. If those tables are
older than the SDK's first migration, the bot refuses to start and names the missing columns.
