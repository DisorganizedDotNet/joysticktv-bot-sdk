// The bot's hourly clean-up: event ids it no longer needs to remember, chat too stale to say, and tips given up on
// long ago (they name viewers: kept a month for whoever runs the bot, then removed).
import type { Store } from "../storage/store";
import { sdkLog, type Logger } from "../telemetry/log";
import type { Tuning } from "./tuning";

export function createCleanup(o: { store: Store; tuning: Tuning; log: Logger; unhandledNote: string; now(): number }) {
  const { store, tuning } = o;
  const log = sdkLog(o.log, "cleanup");
  return () => {
    try {
      store.pruneSeen();
      store.presence.prune(o.now(), tuning.presenceStaleMs); // presence that can no longer count
      store.outgoing.prune(tuning.outboxMaxWaitMs); // too stale to say: the text can name viewers, so it isn't kept
      const old = store.pending.prune(tuning.tipsAbandonedKeepMs, o.unhandledNote);
      if (old) log.warn("tips_removed", "tips never handled were removed after being kept", { count: old, kept_days: Math.round(tuning.tipsAbandonedKeepMs / 86_400_000) });
    } catch (e) {
      log.error("failed", "hourly clean-up failed", {}, e);
    }
  };
}
