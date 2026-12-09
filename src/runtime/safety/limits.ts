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

/** The most keys a limiter remembers at once. Past it, keys it hasn't seen are refused until old windows end. */
export const MAX_KEYS = 100_000;

/** Fixed-window counter: at most `max` uses per key per window. */
export class WindowLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  private swept = 0;
  constructor(
    private windowMs: number,
    private clock: Clock = systemClock,
  ) {}

  allow(key: string, max: number): boolean {
    const now = this.clock.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) {
      if (this.windows.size >= 20_000) {
        // Swept at most once a second (sweeping on every new key would cost the whole table each time). If the table
        // is still full of windows that haven't ended, this is a flood of new keys: they wait for the next window.
        if (now - this.swept >= 1000) {
          this.swept = now;
          for (const [k, v] of this.windows) if (now - v.start >= this.windowMs) this.windows.delete(k);
        }
        if (this.windows.size >= MAX_KEYS) return false;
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
  }

  /** Keys currently remembered (for tests). */
  get size() {
    return this.windows.size;
  }
}
