// With an OpenTelemetry SDK installed (in memory here), the bot's work shows up as traces and metrics, an error reaches
// the error hook, a log line names its trace, and none of it ever carries a viewer's name or words.
import { context, metrics, trace, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { InMemoryProvider, OpenFeature } from "@openfeature/server-sdk";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createBot, defineCommands, wordCommands, text, type BotOptions } from "../../src";
import type { ErrorContext } from "../../src/telemetry";
import { testBot } from "../../src/testing";

const spans = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const meterProvider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 })] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }));
  metrics.setGlobalMeterProvider(meterProvider);
});
afterAll(async () => {
  trace.disable();
  metrics.disable();
  context.disable();
  await OpenFeature.clearProviders();
});
beforeEach(() => spans.reset());

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const jwt = (channel_id: string) => `x.${Buffer.from(JSON.stringify({ channel_id })).toString("base64url")}.y`;

type Seen = { errors: { err: unknown; context: ErrorContext }[]; flags: boolean[] };
function make(seen: Seen, lines: string[] = []) {
  return (opts: BotOptions) =>
    createBot(
      {
        info: { name: "Echo", slug: "echo", emoji: "🔊", operatorName: "Test", contactEmail: "" },
        scopes: ["chat:read", "chat:write"],
        commands: wordCommands("echo", { "": { what: "Pong", reply: "chat" }, boom: { what: "Throws", reply: "chat" }, say: { what: "Repeats", args: [text("words")], reply: "chat" } }, { bareId: "status" }),
        handlers: {
          status: (ctx) => ctx.reply("pong"),
          boom: () => {
            throw new Error("kaboom");
          },
          say: (ctx, { words }) => ctx.reply(`you said ${words}`),
        },
        onTip: async (ctx, tip) => {
          seen.flags.push(await bot.rt.flags.boolean("double-points", false, { channelId: ctx.channelId }));
          bot.rt.log.info("tip.counted", "tip counted", { amount: tip.amount });
        },
        onError: (err, context) => void seen.errors.push({ err, context }),
      },
      { ...opts, logSink: (_level, line) => void lines.push(line) },
    );
  // The handlers reach the bot through this (set by whoever calls make()).
}
let bot: ReturnType<ReturnType<typeof make>>;
const fresh = (): Seen => ({ errors: [], flags: [] });
const start = (seen: Seen, lines: string[] = [], o: Partial<BotOptions> = {}) => {
  const t = testBot((opts) => (bot = make(seen, lines)({ ...opts, ...o })));
  return t;
};
const named = (name: string) => spans.getFinishedSpans().filter((s) => s.name === name);
async function points(name: string) {
  await meterProvider.forceFlush();
  const all = metricExporter.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics));
  return all.filter((m) => m.descriptor.name === name).at(-1)?.dataPoints ?? [];
}

test("a tip is one trace: the event, then the bot's handler under it, with the log line it wrote", async () => {
  const lines: string[] = [];
  const t = start(fresh(), lines);
  t.tip("kat", 50, { id: "tip-1" });
  await t.flush();

  const event = named("joystick.event")[0]!;
  const handler = named("bot.handler")[0]!;
  expect(event.attributes).toMatchObject({ "joystick.event.type": "tipped", "joystick.channel.id": t.CHANNEL, "joystick.event.id": "tip-1" });
  expect(handler.attributes).toMatchObject({ "bot.handler": "onTip", "joystick.channel.id": t.CHANNEL });
  expect(handler.spanContext().traceId).toBe(event.spanContext().traceId);
  expect(handler.parentSpanContext?.spanId).toBe(event.spanContext().spanId);

  const line = JSON.parse(lines.find((l) => l.includes("tip.counted"))!);
  expect(line).toMatchObject({ event: "tip.counted", trace_id: event.spanContext().traceId, span_id: handler.spanContext().spanId });
});

test("a handler that throws: its span fails with the error, the error hook hears it, and the counters move", async () => {
  const seen = fresh();
  const t = start(seen);
  t.chat("viewer", "!echo boom");

  const handler = named("bot.handler").find((s) => s.attributes["bot.handler"] === "command:boom")!;
  expect(handler.status.code).toBe(SpanStatusCode.ERROR);
  expect(handler.events.map((e) => e.name)).toContain("exception");
  expect(seen.errors).toHaveLength(1);
  expect(seen.errors[0]!.context).toEqual({ where: "command:boom", channelId: t.CHANNEL });
  expect((seen.errors[0]!.err as Error).message).toBe("kaboom");

  const errors = await points("bot.handler.errors");
  expect(errors.find((p) => p.attributes.handler === "command:boom")?.value).toBeGreaterThanOrEqual(1);
});

test("an error hook that throws doesn't break the bot", () => {
  const t = testBot((opts) =>
    createBot(
      {
        info: { name: "Echo", slug: "hook", emoji: "🔊", operatorName: "Test", contactEmail: "" },
        scopes: [],
        commands: wordCommands("echo", { "": { what: "Throws", reply: "chat" } }, { bareId: "status" }),
        handlers: {
          status: () => {
            throw new Error("first");
          },
        },
        onError: () => {
          throw new Error("the tracker is down");
        },
      },
      { ...opts, logSink: () => {} },
    ),
  );
  expect(() => t.chat("viewer", "!echo")).not.toThrow();
});

test("events and commands are counted by type, verb and what became of them", async () => {
  const t = start(fresh());
  t.bot.rt.store.blocks.add(t.CHANNEL, "troll");
  t.chat("viewer", "!echo");
  t.chat("troll", "!echo"); // blocked by the streamer
  t.chat("viewer", "hello", { id: "same" });
  t.chat("viewer", "hello", { id: "same" }); // delivered twice
  t.presence("viewer");
  t.streamEvent("followed", { who: "viewer" });

  const received = await points("joystick.events.received");
  const of = (type: string) => received.find((p) => p.attributes.bot === "echo" && p.attributes.type === type)?.value as number;
  expect(of("new_message")).toBeGreaterThanOrEqual(3);
  expect(of("enter_stream")).toBeGreaterThanOrEqual(1);
  expect(of("followed")).toBeGreaterThanOrEqual(1);
  expect((await points("joystick.events.duplicate")).find((p) => p.attributes.type === "new_message")?.value).toBeGreaterThanOrEqual(1);

  const commands = await points("bot.commands");
  const outcome = (o: string) => commands.find((p) => p.attributes.verb === "status" && p.attributes.outcome === o)?.value;
  expect(outcome("ran")).toBeGreaterThanOrEqual(1);
  expect(outcome("blocked")).toBeGreaterThanOrEqual(1);
  expect((await points("bot.handler.duration")).some((p) => p.attributes.handler === "command:status")).toBe(true);
});

test("the counters that say something went wrong are there at zero from the start", async () => {
  // One that first appears at 1 never went up as far as Prometheus can tell, so an alert on its increase stays quiet.
  const t = testBot((o) =>
    createBot(
      { info: { name: "Calm", slug: "calm", emoji: "🌤️", operatorName: "Test", contactEmail: "" }, scopes: [], commands: wordCommands("calm", { "": { what: "Pong", reply: "chat" } }, { bareId: "status" }), handlers: { status: (ctx) => ctx.reply("pong") } },
      { ...o, logSink: () => {} },
    ),
  );
  const calm = async (name: string) =>
    (await points(name)).filter((p) => p.attributes.bot === "calm").map((p) => [p.attributes.type ?? p.attributes.reason ?? p.attributes.result ?? "", p.value]);
  expect(await calm("bot.events.abandoned")).toEqual([["tipped", 0]]);
  expect((await calm("bot.outbox.dropped")).sort()).toEqual([["stale", 0], ["too_many_commands", 0], ["too_many_tips", 0]]);
  expect((await calm("joystick.token.refreshes")).sort()).toEqual([["failed", 0], ["ok", 0], ["revoked", 0]]);
  expect(await calm("joystick.gateway.refused_actions")).toEqual([["", 0]]);
  t.bot.stop();
});

test("a call to Joystick's REST API is a span and a timing, named by endpoint family only", async () => {
  const t = start(fresh(), [], { fetch: async () => json({ items: [] }) });
  t.bot.rt.store.installs.save({ accessToken: jwt("ch1"), refreshToken: "r", expiresAt: Date.now() + 30 * 86_400_000 });
  await t.bot.rt.joystick("ch1").moderation.unban("some_viewer_name");

  const call = named("joystick.rest")[0]!;
  expect(call.attributes).toMatchObject({ "http.request.method": "DELETE", "joystick.rest.route": "/chat", "http.response.status_code": 200 });
  expect(JSON.stringify(call.attributes)).not.toContain("some_viewer_name");
  const timing = (await points("joystick.rest.duration")).find((p) => p.attributes.route === "/chat" && p.attributes.method === "DELETE");
  expect(timing?.attributes.status).toBe(200);
});

test("a web request is a span; the path, which can hold a control secret, is never recorded", async () => {
  const t = start(fresh());
  const res = await t.bot.app.handle(new Request("http://localhost/control/SECRET-IN-AN-OLD-LINK"));
  const health = await t.bot.app.handle(new Request("http://localhost/health"));
  expect(health.status).toBe(200);

  const requests = named("HTTP GET");
  expect(requests.map((s) => s.attributes["http.route.group"])).toEqual(["other", "health"]);
  expect(requests[0]!.attributes["http.response.status_code"]).toBe(res.status);
  expect(JSON.stringify(spans.getFinishedSpans().map((s) => [s.name, s.attributes]))).not.toContain("SECRET-IN-AN-OLD-LINK");
  expect((await points("http.server.request.duration")).some((p) => p.attributes.group === "health" && p.attributes.status === 200)).toBe(true);
});

test("no span, span event or metric ever carries a viewer's name or what they wrote", async () => {
  const t = start(fresh());
  t.allowWhispers();
  const NAME = "Zelda_The_Viewer";
  const WORDS = "purple-monkey-dishwasher";
  t.chat(NAME, `!echo say ${WORDS}`);
  t.chat(NAME, WORDS);
  t.edit(NAME, "m1", `${WORDS} again`, WORDS);
  t.tip(NAME, 25, { message: WORDS });
  t.presence(NAME);
  t.streamEvent("followed", { who: NAME });
  t.streamEvent("tip_goal_increased", { by_user: NAME, amount: 5, current: 10, previous: 5 });
  await t.flush();

  const traced = JSON.stringify(spans.getFinishedSpans().map((s) => [s.name, s.attributes, s.events.map((e) => [e.name, e.attributes])]));
  expect(spans.getFinishedSpans().length).toBeGreaterThan(8);
  expect(traced).not.toContain(NAME);
  expect(traced).not.toContain(WORDS);

  await meterProvider.forceFlush();
  const measured = JSON.stringify(metricExporter.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => [m.descriptor.name, m.dataPoints.map((p) => p.attributes)]))));
  expect(measured).not.toContain(NAME);
  expect(measured).not.toContain(WORDS);
  expect(measured).not.toContain(t.CHANNEL === "ch1" ? "\"ch1\"" : t.CHANNEL); // channel ids stay off metrics
});

test("flags: the default until a provider is set, then per channel, and each answer is noted on the trace", async () => {
  await OpenFeature.clearProviders();
  const seen = fresh();
  const t = start(seen);
  t.tip("kat", 5);
  await t.flush();
  expect(seen.flags).toEqual([false]);

  await OpenFeature.setProviderAndWait(
    new InMemoryProvider({
      "double-points": { variants: { on: true, off: false }, defaultVariant: "off", disabled: false, contextEvaluator: (ctx) => (ctx.targetingKey === "ch-beta" ? "on" : "off") },
    }),
  );
  spans.reset();
  t.tip("kat", 5, { channel: "ch-beta" });
  t.tip("kat", 5);
  await t.flush();
  expect(seen.flags).toEqual([false, true, false]);

  const noted = named("bot.handler").flatMap((s) => s.events.filter((e) => e.name === "feature_flag.evaluation").map((e) => e.attributes));
  expect(noted).toContainEqual({ "feature_flag.key": "double-points", "feature_flag.result.variant": "on" });
  expect(noted).toContainEqual({ "feature_flag.key": "double-points", "feature_flag.result.variant": "off" });
});
