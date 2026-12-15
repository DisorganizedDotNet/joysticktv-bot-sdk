// Metrics, through the OpenTelemetry API: every instrument the SDK has, defined in one place. They record nothing
// unless the application installs an OpenTelemetry SDK, and it must do that before `createBot` runs: a meter made
// earlier stays silent.
//
// Privacy and size: attributes are a bot's slug, event types, handler and verb names, status codes. Never a username,
// and never a channel id (one series per channel would grow with every install; channel ids go on traces).
import { metrics, type Attributes, type ObservableResult } from "@opentelemetry/api";
import { INSTRUMENTATION } from "./tracing";

/** What became of a command a viewer typed. */
export type CommandOutcome = "ran" | "bad_arguments" | "blocked" | "paused" | "not_allowed" | "cooldown" | "channel_limit" | "mod_limit";

/** Numbers read when metrics are collected, not counted as they happen. */
export type Gauges = { installs(): number; connected(): number; queued(): number };

const DROP_REASONS = ["stale", "too_many_commands", "too_many_tips"] as const;
const REFRESH_RESULTS = ["ok", "revoked", "failed"] as const;

export function createMetrics(bot: string) {
  const meter = metrics.getMeter(INSTRUMENTATION);
  const base: Attributes = { bot };
  const with_ = (attrs: Attributes) => ({ ...base, ...attrs });
  // An event type comes from Joystick: bounded in practice, but capped so a surprise can't grow without limit.
  const typeOf = (type: string) => type.toLowerCase().slice(0, 40);

  const eventsReceived = meter.createCounter("joystick.events.received", { description: "Events received from Joystick, by type" });
  const eventsDuplicate = meter.createCounter("joystick.events.duplicate", { description: "Events dropped because their id was already handled" });
  const eventsUnreadable = meter.createCounter("joystick.events.unreadable", { description: "Events of a known type whose contents couldn't be read" });
  const eventsRetried = meter.createCounter("bot.events.retried", { description: "Events handed to their handler again after it failed" });
  const eventsAbandoned = meter.createCounter("bot.events.abandoned", { description: "Events given up on after their handler failed every attempt" });
  const handlerDuration = meter.createHistogram("bot.handler.duration", { unit: "s", description: "Time a bot handler took, by handler" });
  const handlerErrors = meter.createCounter("bot.handler.errors", { description: "Handlers that threw, by handler" });
  const commands = meter.createCounter("bot.commands", { description: "Commands viewers typed, by verb and what became of them" });
  const disconnects = meter.createCounter("joystick.gateway.disconnects", { description: "Gateway connections closed, by close code" });
  const refused = meter.createCounter("joystick.gateway.refused_actions", { description: "Actions Joystick refused" });
  const dropped = meter.createCounter("bot.outbox.dropped", { description: "Outgoing messages dropped before sending, by reason" });
  const restDuration = meter.createHistogram("joystick.rest.duration", { unit: "s", description: "Joystick REST calls, by method, route and status" });
  const tokenRefreshes = meter.createCounter("joystick.token.refreshes", { description: "Token refreshes, by result" });
  const httpDuration = meter.createHistogram("http.server.request.duration", { unit: "s", description: "Requests the bot's web server answered" });

  const installs = meter.createObservableGauge("joystick.installs", { description: "Channels the bot is installed in" });
  const connected = meter.createObservableGauge("joystick.gateway.connected", { description: "Gateway connections subscribed right now" });
  const queued = meter.createObservableGauge("bot.outbox.queued", { description: "Outgoing messages waiting to be sent" });
  let unobserve: (() => void) | undefined;

  // Counters that say something went wrong start at zero instead of appearing with their first count: to Prometheus a
  // series that first appears at 1 never increased, so an alert on its increase would miss the first one.
  eventsAbandoned.add(0, with_({ type: "tipped" })); // only tips are retried and given up on
  refused.add(0, base);
  for (const reason of DROP_REASONS) dropped.add(0, with_({ reason }));
  for (const result of REFRESH_RESULTS) tokenRefreshes.add(0, with_({ result }));

  return {
    event: (type: string) => eventsReceived.add(1, with_({ type: typeOf(type) })),
    duplicate: (type: string) => eventsDuplicate.add(1, with_({ type: typeOf(type) })),
    unreadable: (type: string) => eventsUnreadable.add(1, with_({ type: typeOf(type) })),
    retried: (type: string) => eventsRetried.add(1, with_({ type: typeOf(type) })),
    abandoned: (type: string) => eventsAbandoned.add(1, with_({ type: typeOf(type) })),
    handler: (handler: string, seconds: number) => handlerDuration.record(seconds, with_({ handler })),
    handlerError: (handler: string) => handlerErrors.add(1, with_({ handler })),
    command: (verb: string, outcome: CommandOutcome) => commands.add(1, with_({ verb, outcome })),
    disconnect: (code: number) => disconnects.add(1, with_({ code })),
    refusedAction: () => refused.add(1, base),
    dropped: (reason: (typeof DROP_REASONS)[number], count = 1) => dropped.add(count, with_({ reason })),
    rest: (method: string, route: string, status: number, seconds: number) => restDuration.record(seconds, with_({ method, route, status })),
    tokenRefresh: (result: (typeof REFRESH_RESULTS)[number]) => tokenRefreshes.add(1, with_({ result })),
    http: (method: string, group: string, status: number, seconds: number) => httpDuration.record(seconds, with_({ method, group, status })),
    /** Says where the gauges read their numbers from. Returns nothing; `close` stops them. */
    observe(read: Gauges) {
      const a = (r: ObservableResult) => r.observe(read.installs(), base);
      const b = (r: ObservableResult) => r.observe(read.connected(), base);
      const c = (r: ObservableResult) => r.observe(read.queued(), base);
      installs.addCallback(a);
      connected.addCallback(b);
      queued.addCallback(c);
      unobserve = () => (installs.removeCallback(a), connected.removeCallback(b), queued.removeCallback(c));
    },
    close() {
      unobserve?.();
      unobserve = undefined;
    },
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
