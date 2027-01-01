/**
 * Sliding-window in-memory rate limiter to protect 6-digit room codes
 * against brute-force enumeration.
 */
export class JoinRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  allow(clientKey: string): boolean {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(clientKey) ?? [];
    const recent = prev.filter((t) => t > cutoff);
    if (recent.length >= this.maxAttempts) {
      this.hits.set(clientKey, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(clientKey, recent);
    return true;
  }

  prune(): void {
    const cutoff = this.nowFn() - this.windowMs;
    for (const [key, timestamps] of this.hits.entries()) {
      const recent = timestamps.filter((t) => t > cutoff);
      if (recent.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, recent);
      }
    }
  }
}
