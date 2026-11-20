import { createRailwaySafeRedis } from "@pdf-collab/sync-gateway";

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
}

export interface IRateLimiter {
  consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
  close(): Promise<void>;
}

/**
 * In-memory fixed/sliding window rate limiter for local dev & unit tests.
 */
export class MemoryRateLimiter implements IRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const cur = this.buckets.get(key);
    if (!cur || now >= cur.resetAtMs) {
      const resetAtMs = now + windowMs;
      this.buckets.set(key, { count: 1, resetAtMs });
      return { allowed: true, limit, remaining: Math.max(0, limit - 1), resetAtMs };
    }
    cur.count += 1;
    return {
      allowed: cur.count <= limit,
      limit,
      remaining: Math.max(0, limit - cur.count),
      resetAtMs: cur.resetAtMs,
    };
  }

  async close(): Promise<void> {
    this.buckets.clear();
  }
}

const LUA_RATE_LIMIT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return { current, ttl }
`;

/**
 * Atomic Railway Redis rate limiter shared across all API replicas.
 */
export class RedisRateLimiter implements IRateLimiter {
  private readonly redis: ReturnType<typeof createRailwaySafeRedis>;

  constructor(redisUrl: string) {
    this.redis = createRailwaySafeRedis(redisUrl);
  }

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    try {
      const res = (await this.redis.eval(
        LUA_RATE_LIMIT,
        1,
        `ratelimit:http:${key}`,
        String(windowMs)
      )) as [number, number];
      const count = Number(res[0] ?? 1);
      const ttl = Math.max(0, Number(res[1] ?? windowMs));
      return {
        allowed: count <= limit,
        limit,
        remaining: Math.max(0, limit - count),
        resetAtMs: Date.now() + ttl,
      };
    } catch {
      // Fail open on transient Redis blips so valid traffic is not blackholed
      return { allowed: true, limit, remaining: limit, resetAtMs: Date.now() + windowMs };
    }
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
