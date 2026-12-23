export interface FailureBucket {
  count: number;
  resetAt: number;
}

export class BoundedFailureLimiter {
  private readonly buckets = new Map<string, FailureBucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys: number,
  ) {}

  isLimited(key: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return false;
    }
    if (now > bucket.resetAt) {
      this.buckets.delete(key);
      return false;
    }
    return bucket.count >= this.limit;
  }

  record(key: string, now = Date.now()): void {
    this.sweep(now);
    const bucket = this.buckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      this.evictIfNeeded();
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    bucket.count += 1;
  }

  size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }

  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now > bucket.resetAt) {
        this.buckets.delete(key);
      }
    }
  }

  private evictIfNeeded(): void {
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.buckets.delete(oldest);
    }
  }
}
