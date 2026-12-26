const buckets = new Map();
let lastSweep = 0;

export function rateLimit({ limit, windowMs, message }) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.method}:${req.path}:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    if (buckets.size > 10_000 && now - lastSweep > 60_000) {
      lastSweep = now;
      for (const [candidate, value] of buckets) if (value.resetAt <= now) buckets.delete(candidate);
    }

    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - bucket.count - 1)));
    res.setHeader('RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count >= limit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({ error: message });
    }
    bucket.count += 1;
    next();
  };
}
