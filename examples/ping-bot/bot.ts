// The smallest bot: a viewer types `!ping` and it answers `pong`.
//
//   JOYSTICK_CLIENT_ID=… JOYSTICK_CLIENT_SECRET=… PUBLIC_URL=https://your-bot.example bun run examples/ping-bot/bot.ts
//
// Then open <PUBLIC_URL>/install as the streamer to add it to a channel.
import { createBot, defineCommands } from "@disorganizeddotnet/joysticktv-bot-sdk";

createBot({
  info: { name: "Ping", slug: "ping", command: "ping", emoji: "🏓", operatorName: "You", contactEmail: "you@example.com" },
  scopes: ["chat:read", "chat:write", "stream:read"],
  commands: defineCommands({ status: { what: "Answers pong", reply: "chat" } }, { overlay: false }),
  handlers: { status: (ctx) => ctx.reply("pong") },
}).start();
