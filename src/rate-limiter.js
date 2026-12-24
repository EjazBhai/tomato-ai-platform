/**
 * Sliding-window Rate Limiter (per API key) + INR/Token Budget Guard (per team)
 * O(1) amortized in-memory hot-path check; production docker-compose maps this to Redis Lua scripts.
 */

export class SlidingWindowRateLimiter {
  constructor(windowMs = 60_000, redisClient = null) {
    this.windowMs = windowMs;
    this.redis = redisClient;
    this.buckets = new Map(); // keyHash -> number[] timestamps
  }

  async checkAsync(keyHash, rpmLimit) {
    const limit = Number(rpmLimit || 120);
    if (this.redis?.enabled) {
      try {
        const winSec = Math.max(1, Math.round(this.windowMs / 1000));
        const bucket = Math.floor(Date.now() / this.windowMs);
        const count = await this.redis.incrWithWindow(`tomato:rl:${keyHash}:${bucket}`, winSec);
        if (count > limit) {
          return { allowed: false, remaining: 0, limit, retryAfterSec: winSec };
        }
        return { allowed: true, remaining: Math.max(0, limit - count), limit, retryAfterSec: 0 };
      } catch {
        // Safe fallback to local sliding window if Redis is transiently unreachable
      }
    }
    return this.check(keyHash, rpmLimit);
  }

  check(keyHash, rpmLimit) {
    const limit = Number(rpmLimit || 120);
    const now = Date.now();
    const cutoff = now - this.windowMs;

    let arr = this.buckets.get(keyHash);
    if (!arr) {
      arr = [];
      this.buckets.set(keyHash, arr);
    }

    // Evict expired timestamps from front
    while (arr.length > 0 && arr[0] <= cutoff) {
      arr.shift();
    }

    if (arr.length >= limit) {
      const oldest = arr[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        limit,
        retryAfterSec,
      };
    }

    arr.push(now);
    return {
      allowed: true,
      remaining: limit - arr.length,
      limit,
      retryAfterSec: 0,
    };
  }

  reset() {
    this.buckets.clear();
  }
}

export function checkTeamBudget(team) {
  if (team.budget_inr !== undefined && team.spend_inr >= team.budget_inr) {
    return {
      allowed: false,
      reason: `Team INR budget exceeded (spend ₹${team.spend_inr.toFixed(4)} >= budget ₹${team.budget_inr.toFixed(2)})`,
      code: 'budget_exceeded',
    };
  }
  if (team.token_budget !== undefined && team.tokens_used >= team.token_budget) {
    return {
      allowed: false,
      reason: `Team token budget exceeded (${team.tokens_used} >= ${team.token_budget})`,
      code: 'token_budget_exceeded',
    };
  }
  return { allowed: true };
}
