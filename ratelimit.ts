import { HttpError } from "../types";
// Ограничение частоты на уровне изолята (best-effort). Для жёсткого лимита добавьте Cloudflare Rate Limiting rule на /api/*.
const hits = new Map<string, { n: number; t: number }>();
export function rateLimit(key: string, max = 60, windowMs = 60_000) {
  const now = Date.now(); const h = hits.get(key);
  if (!h || now - h.t > windowMs) { hits.set(key, { n: 1, t: now }); if (hits.size > 5000) hits.clear(); return; }
  if (++h.n > max) throw new HttpError(429, "rate_limited");
}
