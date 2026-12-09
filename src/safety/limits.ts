export type Clock = { now(): number };
export const systemClock: Clock = { now: () => Date.now() };

/** Per-key cooldowns: `hit` returns true while the key is cooling down, otherwise records the use. */
export class Cooldowns {
  private last = new Map<string, number>();
  constructor(private clock: Clock = systemClock) {}

  hit(key: string, seconds: number): boolean {
    if (seconds <= 0) return false;
    const now = this.clock.now();
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < seconds * 1000) return true;
    this.last.set(key, now);
    if (this.last.size > 20_000) for (const [k, t] of this.last) if (now - t > 3_600_000) this.last.delete(k);
    return false;
  }

  clear() {
    this.last.clear();
  }
}

/** Fixed-window counter: at most `max` uses per key per window. */
export class WindowLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  constructor(
    private windowMs: number,
    private clock: Clock = systemClock,
  ) {}

  allow(key: string, max: number): boolean {
    const now = this.clock.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(key, w);
      if (this.windows.size > 20_000)
        for (const [k, v] of this.windows) if (now - v.start >= this.windowMs) this.windows.delete(k);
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
