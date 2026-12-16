export interface LoginRateLimiter {
  consume(key: string, now?: number): boolean;
  reset(key: string): void;
}

export function createLoginRateLimiter(maxAttempts = 5, windowMs = 60_000): LoginRateLimiter {
  const attemptsByKey = new Map<string, number[]>();
  let nextGlobalPruneAt = 0;

  function pruneExpired(now: number): void {
    if (now < nextGlobalPruneAt) {
      return;
    }
    for (const [key, attempts] of attemptsByKey) {
      const recent = attempts.filter((timestamp) => now - timestamp < windowMs);
      if (recent.length > 0) {
        attemptsByKey.set(key, recent);
      } else {
        attemptsByKey.delete(key);
      }
    }
    nextGlobalPruneAt = now + windowMs;
  }

  function recentAttempts(key: string, now: number): number[] {
    pruneExpired(now);
    const recent = (attemptsByKey.get(key) ?? []).filter((timestamp) => now - timestamp < windowMs);
    if (recent.length > 0) {
      attemptsByKey.set(key, recent);
    } else {
      attemptsByKey.delete(key);
    }
    return recent;
  }

  return {
    consume(key, now = Date.now()) {
      const recent = recentAttempts(key, now);
      if (recent.length >= maxAttempts) {
        return false;
      }
      attemptsByKey.set(key, [...recent, now]);
      return true;
    },
    reset(key) {
      attemptsByKey.delete(key);
    },
  };
}
