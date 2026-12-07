// rateLimit.js -- a fixed-window, per-key request limiter. In memory; the map
// is a single process.

export function createRateLimiter({ windowMs = 60_000, max = 120, now = Date.now } = {}) {
  const hits = new Map();
  let sweptAt = now();
  return function allow(key) {
    const t = now();
    if (t - sweptAt > windowMs) {
      for (const [k, v] of hits) if (t - v.start >= windowMs) hits.delete(k);
      sweptAt = t;
    }
    const slot = hits.get(key);
    if (!slot || t - slot.start >= windowMs) {
      hits.set(key, { start: t, n: 1 });
      return true;
    }
    slot.n += 1;
    return slot.n <= max;
  };
}
