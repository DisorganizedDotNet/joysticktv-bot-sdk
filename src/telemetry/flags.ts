// Feature flags, through OpenFeature. The SDK only asks; where the answers come from (a file, environment variables, a
// flag service) is the application's choice, made by setting an OpenFeature provider. With none set, every flag is its
// default.
//
// A flag is asked for a channel, so it can be on for one channel and off for the rest. Each answer is noted on the span
// in progress, so a trace shows which variant handled the event.
import { trace } from "@opentelemetry/api";
import { OpenFeature, type EvaluationContext, type Hook, type JsonValue } from "@openfeature/server-sdk";

const onSpan: Hook = {
  after(hookContext, details) {
    trace.getActiveSpan()?.addEvent("feature_flag.evaluation", {
      "feature_flag.key": hookContext.flagKey,
      "feature_flag.result.variant": String(details.variant ?? details.value),
    });
  },
};

export type FlagOptions = { channelId?: string; context?: Record<string, string | number | boolean> };

export function createFlags(bot: string) {
  const client = OpenFeature.getClient(bot);
  client.addHooks(onSpan);
  const ctx = (o?: FlagOptions): EvaluationContext => ({ bot, ...(o?.channelId ? { targetingKey: o.channelId, channel: o.channelId } : {}), ...o?.context });
  return {
    boolean: (key: string, fallback: boolean, o?: FlagOptions) => client.getBooleanValue(key, fallback, ctx(o)),
    string: (key: string, fallback: string, o?: FlagOptions) => client.getStringValue(key, fallback, ctx(o)),
    number: (key: string, fallback: number, o?: FlagOptions) => client.getNumberValue(key, fallback, ctx(o)),
    object: <T extends JsonValue>(key: string, fallback: T, o?: FlagOptions) => client.getObjectValue<T>(key, fallback, ctx(o)),
  };
}

export type Flags = ReturnType<typeof createFlags>;
