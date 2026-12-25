/**
 * Sliding-window rate limits.
 *
 * With Redis the check-and-record step is one Lua script, so concurrent requests on different API
 * instances cannot all slip under the limit at once (the previous implementation read the count
 * and added the hit in two round trips). Without Redis (development) an in-memory window is used.
 * Identities are hashed before they become keys, so e-mail addresses never sit in Redis.
 */
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from '../../lib/crypto/tokens.ts';

export interface Limit {
  maxHits: number;
  windowSeconds: number;
}

/** Limits per scope (per identity: account, e-mail + IP, phone + IP, ... as each route decides). */
export const LIMITS = {
  login: { maxHits: 5, windowSeconds: 15 * 60 },
  register_ip: { maxHits: 10, windowSeconds: 60 * 60 },
  verify_request: { maxHits: 3, windowSeconds: 10 * 60 },
  password_forgot: { maxHits: 3, windowSeconds: 15 * 60 },
  password_forgot_email: { maxHits: 5, windowSeconds: 60 * 60 },
  mfa_verify: { maxHits: 6, windowSeconds: 10 * 60 },
  mfa_user: { maxHits: 10, windowSeconds: 15 * 60 },
  phone_otp_send: { maxHits: 3, windowSeconds: 10 * 60 },
  phone_otp_check: { maxHits: 6, windowSeconds: 10 * 60 },
  phone_number: { maxHits: 10, windowSeconds: 60 * 60 },
  care_invite: { maxHits: 20, windowSeconds: 60 * 60 },
  message: { maxHits: 60, windowSeconds: 60 },
  agent_run: { maxHits: 60, windowSeconds: 60 * 60 },
  upload: { maxHits: 60, windowSeconds: 60 * 60 },
  clinical_tool: { maxHits: 300, windowSeconds: 60 * 60 },
} as const satisfies Record<string, Limit>;

export type LimitScope = keyof typeof LIMITS;

const SLIDING_WINDOW = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return tonumber(ARGV[2]) - (tonumber(ARGV[1]) - tonumber(oldest[2]))
end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 0
`;

export interface RateLimiter {
  readonly backend: 'redis' | 'memory';
  /** Record a hit; returns the seconds to wait (0 means allowed). */
  hit(scope: LimitScope, identity: string): Promise<number>;
  reset(scope: LimitScope, identity: string): Promise<void>;
}

function keyFor(scope: LimitScope, identity: string): string {
  return `mipaas:rl:${scope}:${sha256Hex(identity).slice(0, 32)}`;
}


class MemoryRateLimiter implements RateLimiter {
  readonly backend = 'memory';
  private hits = new Map<string, number[]>();
  private lastSweep = Date.now();

  hit(scope: LimitScope, identity: string): Promise<number> {
    const { maxHits, windowSeconds } = LIMITS[scope];
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    this.sweep(now);
    const key = keyFor(scope, identity);
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= maxHits) {
      this.hits.set(key, recent);
      return Promise.resolve(Math.max(1, Math.ceil((windowMs - (now - (recent[0] ?? now))) / 1000)));
    }
    recent.push(now);
    this.hits.set(key, recent);
    return Promise.resolve(0);
  }


  reset(scope: LimitScope, identity: string): Promise<void> {
    this.hits.delete(keyFor(scope, identity));
    return Promise.resolve();
  }


  /** Drop stale keys every five minutes so memory stays bounded. */
  private sweep(now: number): void {
    if (now - this.lastSweep < 300_000) {
      return;
    }
    this.lastSweep = now;
    this.hits = new Map(
      [...this.hits]
        .map(([key, list]) => [key, list.filter((at) => now - at < 3_600_000)] as const)
        .filter(([, list]) => list.length > 0),
    );
  }
}

class RedisRateLimiter implements RateLimiter {
  readonly backend = 'redis';
  private readonly fallback = new MemoryRateLimiter();
  private readonly redis: Redis;
  private readonly onError: (error: unknown) => void;

  constructor(redis: Redis, onError: (error: unknown) => void) {
    this.redis = redis;
    this.onError = onError;
  }


  async hit(scope: LimitScope, identity: string): Promise<number> {
    const { maxHits, windowSeconds } = LIMITS[scope];
    try {
      const waitMs = (await this.redis.eval(
        SLIDING_WINDOW,
        1,
        keyFor(scope, identity),
        Date.now(),
        windowSeconds * 1000,
        maxHits,
        randomUUID(),
      )) as number;
      return waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : 0;
    } catch (error) {
      // Redis briefly unavailable: keep limiting in this process rather than letting everything through.
      this.onError(error);
      return this.fallback.hit(scope, identity);
    }
  }


  async reset(scope: LimitScope, identity: string): Promise<void> {
    await this.fallback.reset(scope, identity);
    try {
      await this.redis.del(keyFor(scope, identity));
    } catch (error) {
      this.onError(error);
    }
  }
}

export function createRateLimiter(redis: Redis | null, onError: (error: unknown) => void): RateLimiter {
  return redis ? new RedisRateLimiter(redis, onError) : new MemoryRateLimiter();
}
