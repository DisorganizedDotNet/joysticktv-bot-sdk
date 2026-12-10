export type Clock = { now(): number };
export const systemClock: Clock = { now: () => Date.now() };

/** Per-key cooldowns: `hit` returns true while the key is cooling down, otherwise records the use. */
export class Cooldowns {
  private last = new Map<string, number>();
  private swept = 0;
  constructor(private clock: Clock = systemClock) {}

  hit(key: string, seconds: number): boolean {
    if (seconds <= 0) return false;
    const now = this.clock.now();
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < seconds * 1000) return true;
    this.last.set(key, now);
    // Swept at most once a minute: sweeping on every new key would make each one cost as much as the whole table.
    if (this.last.size > 20_000 && now - this.swept >= 60_000) {
      this.swept = now;
      for (const [k, t] of this.last) if (now - t > 3_600_000) this.last.delete(k);
    }
    return false;
  }

  clear() {
    this.last.clear();
  }
}

/** The most keys a limiter remembers at once. Past it, a key it hasn't seen is counted under its wider key. */
export const MAX_KEYS = 100_000;
/** When even the wider keys are full, how many keys' worth of budget all remaining newcomers share. */
const SHARED_BUDGET = 20;

/** Fixed-window counter: at most `max` uses per key per window. */
export class WindowLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  private overflow = new Map<string, { start: number; count: number }>();
  private shared = { start: 0, count: 0 };
  private swept = 0;
  private overflowSwept = 0;
  constructor(
    private windowMs: number,
    private clock: Clock = systemClock,
    /** The most keys remembered at once (the bot's `limiterMaxKeys`). */
    private maxKeys: number = MAX_KEYS,
  ) {}

  /**
   * `coarse` is a wider key the caller also belongs to (a visitor's network, say). It is only used when the table is
   * full of live windows: a key that isn't in the table yet is then counted under its coarse key, so a flood of new
   * keys from a few networks uses up those networks' budgets and not everyone else's.
   */
  allow(key: string, max: number, coarse?: string): boolean {
    const now = this.clock.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) {
      if (this.windows.size >= Math.min(20_000, this.maxKeys)) {
        // Swept at most once a second (sweeping on every new key would cost the whole table each time).
        if (now - this.swept >= 1000) {
          this.swept = now;
          for (const [k, v] of this.windows) if (now - v.start >= this.windowMs) this.windows.delete(k);
        }
        if (this.windows.size >= this.maxKeys) {
          if (coarse === undefined || coarse === key) return false;
          // The coarse keys get their own, smaller table, so they can't be crowded out the same way.
          let c = this.overflow.get(coarse);
          if (!c || now - c.start >= this.windowMs) {
            if (this.overflow.size >= this.maxKeys / 10) {
              if (now - this.overflowSwept >= 1000) {
                this.overflowSwept = now;
                for (const [k, v] of this.overflow) if (now - v.start >= this.windowMs) this.overflow.delete(k);
              }
              // That table is full too: every network there is seems to be sending new visitors. What is left is one
              // budget for all of them together, so some still get through.
              if (this.overflow.size >= this.maxKeys / 10) {
                if (now - this.shared.start >= this.windowMs) this.shared = { start: now, count: 0 };
                if (this.shared.count >= max * SHARED_BUDGET) return false;
                this.shared.count++;
                return true;
              }
            }
            c = { start: now, count: 0 };
            this.overflow.set(coarse, c);
          }
          if (c.count >= max) return false;
          c.count++;
          return true;
        }
      }
      w = { start: now, count: 0 };
      this.windows.set(key, w);
    }
    if (w.count >= max) return false;
    w.count++;
    return true;
  }

  /** Forgets every finished window (e.g. client IPs), so keys don't stay in memory after their window ends. */
  prune() {
    const now = this.clock.now();
    for (const [k, v] of this.windows) if (now - v.start >= this.windowMs) this.windows.delete(k);
    for (const [k, v] of this.overflow) if (now - v.start >= this.windowMs) this.overflow.delete(k);
  }

  /** Keys currently remembered (for tests). */
  get size() {
    return this.windows.size;
  }
}
