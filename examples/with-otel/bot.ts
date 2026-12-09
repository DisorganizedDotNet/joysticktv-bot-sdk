// A bot whose traces, metrics and errors go somewhere, and that asks a feature flag per channel.
//
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 OTEL_SERVICE_NAME=points-bot bun run examples/with-otel/bot.ts
import { flushTelemetry } from "./telemetry"; // first: before the bot is created
import { createBot, defineCommands } from "@disorganizeddotnet/joysticktv-bot-sdk";

const bot = createBot({
  info: { name: "Points", slug: "points", command: "points", emoji: "⭐", operatorName: "You", contactEmail: "you@example.com" },
  scopes: ["chat:read", "chat:write", "stream:read"],
  commands: defineCommands({ status: { what: "Says hello", reply: "chat" } }, { overlay: false }),
  handlers: { status: (ctx) => ctx.reply("hello") },
  // Runs inside the event's trace: the flag's answer and this log line are attached to it.
  onTip: async (ctx, tip) => {
    const double = await bot.rt.flags.boolean("double-points", false, { channelId: ctx.channelId });
    bot.rt.log.info("points.added", "points added", { channel: ctx.channelId, points: tip.amount * (double ? 2 : 1) });
  },
  // Every error the SDK catches, already logged and recorded on its trace. Send it to your error tracker here.
  onError: (err, context) => console.error("bot error in", context.where, err),
  // The bot exits on SIGTERM by itself; this sends what telemetry is still buffered first.
  onShutdown: flushTelemetry,
});
bot.start();
