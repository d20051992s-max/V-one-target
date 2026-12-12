// V-ONE TARGET — единый файл Worker (без папок, чтобы загружать с телефона)

// ===== types.ts =====
interface Env {
  DB: D1Database;
  BOT_TOKEN: string; WEBHOOK_SECRET: string;
  STARS_PER_USD?: string; CRYPTO_PAY_TOKEN?: string;
  ADMIN_BOOTSTRAP_TG_ID?: string;
}
interface TgUser { id: number; username?: string; first_name?: string; language_code?: string }
class HttpError extends Error { constructor(public status: number, public code: string) { super(code); } }
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });


// ===== lib/auth.ts =====
const enc = new TextEncoder();
async function hmac(key: BufferSource, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}
/** Проверка подлинности Telegram Mini App initData (HMAC по схеме WebAppData). */
async function verifyInitData(initData: string, botToken: string, maxAgeSec = 86400): Promise<TgUser> {
  const p = new URLSearchParams(initData); const hash = p.get("hash");
  if (!hash) throw new HttpError(401, "bad_init_data");
  p.delete("hash");
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = await hmac(enc.encode("WebAppData"), botToken);
  if (!safeEqual(hex(await hmac(secret, dcs)), hash)) throw new HttpError(401, "bad_signature");
  const age = Date.now() / 1000 - Number(p.get("auth_date") || 0);
  if (!(age >= 0 && age < maxAgeSec)) throw new HttpError(401, "init_data_expired");
  try { return JSON.parse(p.get("user") || ""); } catch { throw new HttpError(401, "no_user"); }
}
interface Session { userId: number; tgId: number; adminRole: string | null }
async function authenticate(req: Request, env: Env): Promise<Session> {
  const h = req.headers.get("authorization") || "";
  if (!h.startsWith("tma ")) throw new HttpError(401, "unauthorized");
  const u = await verifyInitData(h.slice(4), env.BOT_TOKEN);
  await env.DB.prepare(
    "INSERT INTO users (tg_id, username, first_name, language) VALUES (?1,?2,?3,?4) ON CONFLICT(tg_id) DO UPDATE SET username=?2, first_name=?3")
    .bind(u.id, u.username ?? null, u.first_name ?? null, u.language_code ?? "ru").run();
  const user = await env.DB.prepare("SELECT id FROM users WHERE tg_id=?").bind(u.id).first<{ id: number }>();
  if (env.ADMIN_BOOTSTRAP_TG_ID && String(u.id) === env.ADMIN_BOOTSTRAP_TG_ID)
    await env.DB.prepare("INSERT OR IGNORE INTO admins (tg_id, role) VALUES (?, 'owner')").bind(u.id).run();
  const adm = await env.DB.prepare("SELECT role FROM admins WHERE tg_id=?").bind(u.id).first<{ role: string }>();
  return { userId: user!.id, tgId: u.id, adminRole: adm?.role ?? null };
}
function requireAdmin(s: Session, roles: string[] = ["owner", "manager", "support"]) {
  if (!s.adminRole || !roles.includes(s.adminRole)) throw new HttpError(403, "forbidden");
}


// ===== lib/ratelimit.ts =====
// Ограничение частоты на уровне изолята (best-effort). Для жёсткого лимита добавьте Cloudflare Rate Limiting rule на /api/*.
const hits = new Map<string, { n: number; t: number }>();
function rateLimit(key: string, max = 60, windowMs = 60_000) {
  const now = Date.now(); const h = hits.get(key);
  if (!h || now - h.t > windowMs) { hits.set(key, { n: 1, t: now }); if (hits.size > 5000) hits.clear(); return; }
  if (++h.n > max) throw new HttpError(429, "rate_limited");
}


// ===== lib/pricing.ts =====
interface Quote { adBudget: number; commission: number; total: number; daily: number; days: number; currency: string }
function quote(opts: { daily?: number; total?: number; days: number }, commissionPct: number, minDaily: number, currency: string): Quote {
  const days = Math.floor(opts.days);
  if (!(days >= 1 && days <= 90)) throw new HttpError(400, "bad_days");
  let adBudget: number;
  if (opts.total && opts.total > 0) adBudget = opts.total;
  else if (opts.daily && opts.daily > 0) adBudget = opts.daily * days;
  else throw new HttpError(400, "bad_budget");
  const daily = adBudget / days;
  if (daily < minDaily) throw new HttpError(400, "daily_budget_below_minimum");
  if (adBudget > 100000) throw new HttpError(400, "budget_too_large");
  const r = (x: number) => Math.round(x * 100) / 100;
  const commission = r(adBudget * commissionPct / 100);
  return { adBudget: r(adBudget), commission, total: r(adBudget + commission), daily: r(daily), days, currency };
}


// ===== lib/notify.ts =====
async function tg(env: Env, method: string, body: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json() as Promise<any>;
}
async function notifyUser(env: Env, tgId: number, text: string) { try { await tg(env, "sendMessage", { chat_id: tgId, text }); } catch {} }
async function notifyAdmins(env: Env, text: string) {
  const { results } = await env.DB.prepare("SELECT tg_id FROM admins").all<{ tg_id: number }>();
  await Promise.all(results.map(a => notifyUser(env, a.tg_id, text)));
}


// ===== adapters/platforms.ts =====
interface LaunchResult { ok: boolean; externalId?: string; reason?: string }
/**
 * Запуск кампании через официальный API площадки.
 * Пока адаптер не подключён и не включён (platforms.auto_launch=1) — возвращаем ok:false,
 * и заказ уходит на ручную проверку. Успешный запуск НЕ имитируется.
 */
async function launchCampaign(_env: Env, platform: string, _order: Record<string, unknown>): Promise<LaunchResult> {
  switch (platform) {
    case "telegram": return { ok: false, reason: "no_public_api_manual_only" };
    case "instagram":
    case "facebook": return { ok: false, reason: "meta_adapter_not_configured" };
    case "google": return { ok: false, reason: "google_adapter_not_configured" };
    default: return { ok: false, reason: "unknown_platform" };
  }
}


// ===== lib/orders.ts =====

const TRANSITIONS: Record<string, string[]> = {
  draft: ["awaiting_payment"], awaiting_payment: ["paid", "failed"], paid: ["in_review", "launching"],
  in_review: ["approved", "rejected"], approved: ["launching", "active", "rejected"], launching: ["active", "failed", "in_review"],
  active: ["paused", "completed"], paused: ["active", "completed"], failed: ["in_review", "refunded"], rejected: ["refunded"],
};
async function setStatus(env: Env, orderId: number, to: string, actor: string, note?: string) {
  const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first<{ status: string }>();
  if (!o) throw new Error("order_not_found");
  if (!(TRANSITIONS[o.status] || []).includes(to)) throw new Error(`bad_transition ${o.status}->${to}`);
  await env.DB.batch([
    env.DB.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").bind(to, orderId),
    env.DB.prepare("INSERT INTO order_events (order_id, actor, from_status, to_status, note) VALUES (?,?,?,?,?)").bind(orderId, actor, o.status, to, note ?? null),
  ]);
}
/** После подтверждённой оплаты: попытка автозапуска, иначе — ручная проверка. */
async function afterPaid(env: Env, orderId: number) {
  const cur = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first<{ status: string }>();
  if (cur?.status === "awaiting_payment") await setStatus(env, orderId, "paid", "system");
  else if (cur?.status !== "paid") return; // уже обработан или не ждёт оплаты

  const o = await env.DB.prepare("SELECT o.*, u.tg_id, p.auto_launch FROM orders o JOIN users u ON u.id=o.user_id JOIN platforms p ON p.code=o.platform WHERE o.id=?").bind(orderId).first<any>();
  if (o.auto_launch) {
    await setStatus(env, orderId, "launching", "system");
    const r = await launchCampaign(env, o.platform, o);
    if (r.ok) {
      await env.DB.prepare("UPDATE orders SET external_campaign_id=? WHERE id=?").bind(r.externalId, orderId).run();
      await setStatus(env, orderId, "active", "system");
      await notifyUser(env, o.tg_id, `Реклама по заказу №${orderId} запущена.`);
      return;
    }
    await setStatus(env, orderId, "in_review", "system", `auto_launch_failed: ${r.reason}`);
  } else await setStatus(env, orderId, "in_review", "system", "manual_review");
  await notifyUser(env, o.tg_id, `Оплата заказа №${orderId} получена. Мы проверяем материалы и запускаем рекламу вручную.`);
  await notifyAdmins(env, `Новый оплаченный заказ №${orderId} (${o.platform}), сумма ${o.total_price} ${o.currency}. Нужна проверка.`);
}



/** Подтверждение оплаты (Stars / crypto). Идемпотентно: повтор события не запускает заказ второй раз. */
async function settle(env: Env, provider: string, ev: { eventId: string; sessionId: string; amount: number; currency: string }) {
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id,provider) VALUES (?,?)").bind(ev.eventId, provider).run();
  const p = await env.DB.prepare("SELECT id,order_id,provider,amount,currency FROM payments WHERE provider_session_id=?").bind(ev.sessionId).first<any>();
  if (!p || p.provider !== provider) throw new HttpError(404, "unknown_session");
  if (Math.abs(p.amount - ev.amount) > 0.01 || p.currency !== ev.currency) throw new HttpError(409, "amount_mismatch");
  await env.DB.prepare("UPDATE payments SET status='paid', paid_at=datetime('now') WHERE id=? AND status!='paid'").bind(p.id).run();
  await afterPaid(env, p.order_id); // безопасно при повторе: продолжает только заказы в статусах awaiting_payment/paid
}

// ===== payments/provider.ts =====
const PROVIDERS = ["stars", "crypto"];
interface Invoice { amount: number; currency: string; invoiceLink?: string; payUrl?: string }
interface PaidEvent { eventId: string; sessionId: string; amount: number; currency: string }

/** Создаёт счёт. sessionId ("p<paymentId>") уходит площадке как payload и возвращается в подтверждении. */
async function createInvoice(env: Env, provider: string, o: { sessionId: string; orderId: number; total: number; currency: string }, origin: string): Promise<Invoice> {
  if (o.currency !== "USD") throw new HttpError(400, "unsupported_currency");
  if (provider === "stars") {
    const rate = Number(env.STARS_PER_USD);
    if (!(rate > 0)) throw new HttpError(501, "stars_rate_not_configured");
    const amount = Math.ceil(o.total * rate);
    const r = await tg(env, "createInvoiceLink", {
      title: `Реклама, заказ №${o.orderId}`, description: "Оплата рекламной кампании V-ONE TARGET",
      payload: o.sessionId, currency: "XTR", prices: [{ label: "Реклама", amount }],
    });
    if (!r.ok || typeof r.result !== "string") throw new HttpError(502, "provider_error");
    return { amount, currency: "XTR", invoiceLink: r.result };
  }
  if (provider === "crypto") {
    if (!env.CRYPTO_PAY_TOKEN) throw new HttpError(501, "crypto_not_configured");
    const res = await fetch("https://pay.crypt.bot/api/createInvoice", {
      method: "POST", headers: { "content-type": "application/json", "Crypto-Pay-API-Token": env.CRYPTO_PAY_TOKEN },
      body: JSON.stringify({ currency_type: "fiat", fiat: "USD", accepted_assets: "USDT,TON,BTC,ETH,LTC,USDC", amount: o.total.toFixed(2),
        description: `Реклама, заказ №${o.orderId}`, payload: o.sessionId, paid_btn_name: "callback", paid_btn_url: origin, expires_in: 3600 }),
    });
    const d: any = await res.json().catch(() => ({}));
    if (!d.ok || !d.result?.bot_invoice_url) throw new HttpError(502, "provider_error");
    return { amount: o.total, currency: "USD", payUrl: d.result.bot_invoice_url };
  }
  throw new HttpError(400, "bad_provider");
}

/** Подпись вебхука CryptoBot: HMAC-SHA256 по телу, ключ — SHA256 от токена приложения. */
async function parseCryptoWebhook(env: Env, req: Request, raw: string): Promise<PaidEvent | null> {
  if (!env.CRYPTO_PAY_TOKEN) throw new HttpError(501, "crypto_not_configured");
  const sig = (req.headers.get("crypto-pay-api-signature") || "").toLowerCase();
  const secret = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.CRYPTO_PAY_TOKEN));
  if (!safeEqual(hex(await hmac(secret, raw)), sig)) throw new HttpError(401, "bad_signature");
  let u: any; try { u = JSON.parse(raw); } catch { throw new HttpError(400, "bad_json"); }
  if (u.update_type !== "invoice_paid") return null;
  const p = u.payload;
  if (!p || p.status !== "paid" || typeof p.payload !== "string") throw new HttpError(400, "bad_payload");
  return { eventId: `crypto:${p.invoice_id}`, sessionId: p.payload, amount: Number(p.amount), currency: String(p.fiat) };
}

// ===== routes/client.ts =====

const OBJECTIVES = ["traffic", "website_visits", "subscribers", "reach", "engagement"];
const str = (v: unknown, max: number, req = true, name = "field") => {
  if (typeof v !== "string") { if (req) throw new HttpError(400, "bad_input:" + name); return ""; }
  const s = v.trim(); if ((req && !s) || s.length > max) throw new HttpError(400, "bad_input:" + name); return s;
};
const num = (v: unknown) => (typeof v === "number" && isFinite(v) && v > 0 ? v : undefined);
const url = (v: unknown, name = "link") => { const s = str(v, 500, true, name).replace(/^(https?:\/\/t\.me\/)@/i, "$1"); try { const u = new URL(s); if (!["https:", "http:"].includes(u.protocol)) throw 0; return s; } catch { throw new HttpError(400, "bad_input:" + name); } };

async function platform(env: Env, code: unknown) {
  const p = await env.DB.prepare("SELECT * FROM platforms WHERE code=? AND enabled=1").bind(code).first<any>();
  if (!p) throw new HttpError(400, "platform_unavailable");
  return p;
}
async function handleClient(req: Request, env: Env, s: Session, path: string): Promise<Response> {
  const m = req.method;
  if (path === "/api/platforms" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT code,title,commission_pct,min_daily_budget,currency FROM platforms WHERE enabled=1").all();
    return json({ platforms: results });
  }
  if (path === "/api/quote" && m === "POST") {
    const b: any = await req.json(); const p = await platform(env, b.platform);
    return json(quote({ daily: num(b.daily_budget), total: num(b.total_budget), days: Number(b.days) }, p.commission_pct, p.min_daily_budget, p.currency));
  }
  if (path === "/api/orders" && m === "POST") {
    const b: any = await req.json(); const p = await platform(env, b.platform);
    if (!OBJECTIVES.includes(b.objective)) throw new HttpError(400, "bad_objective");
    const q = quote({ daily: num(b.daily_budget), total: num(b.total_budget), days: Number(b.days) }, p.commission_pct, p.min_daily_budget, p.currency);
    const geo = { country: str(b.geo?.country, 80, true, "geo.country"), region: str(b.geo?.region, 80, false, "geo.region"), city: str(b.geo?.city, 80, false, "geo.city"), radius_km: num(b.geo?.radius_km) ?? null };
    const age_min = Number(b.audience?.age_min ?? 18), age_max = Number(b.audience?.age_max ?? 65);
    if (!(age_min >= 18 && age_max <= 65 && age_min <= age_max)) throw new HttpError(400, "bad_age_range");
    const audience = { age_min, age_max, language: str(b.audience?.language, 40, false, "audience.language"), interests: (Array.isArray(b.audience?.interests) ? b.audience.interests : []).slice(0, 20).map((x: unknown) => str(x, 100, true, "audience.interests")) };
    const creative = { headline: str(b.creative?.headline, 80, true, "creative.headline"), text: str(b.creative?.text, 500, true, "creative.text"), link: url(b.creative?.link, "creative.link"), image_url: b.creative?.image_url ? url(b.creative.image_url, "creative.image_url") : null, video_url: b.creative?.video_url ? url(b.creative.video_url, "creative.video_url") : null };
    const r = await env.DB.prepare("INSERT INTO orders (user_id,platform,status,objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency) VALUES (?,?, 'draft',?,?,?,?,?,?,?,?,?,?,?)")
      .bind(s.userId, p.code, b.objective, JSON.stringify(geo), JSON.stringify(audience), JSON.stringify(creative), q.daily, q.adBudget, q.days, q.adBudget, q.commission, q.total, q.currency).run();
    return json({ id: r.meta.last_row_id, quote: q }, 201);
  }
  if (path === "/api/orders" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT id,platform,status,objective,ad_budget,commission,total_price,currency,days,created_at FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 100").bind(s.userId).all();
    return json({ orders: results });
  }
  const mo = path.match(/^\/api\/orders\/(\d+)(\/(pay|stats|repeat))?$/);
  if (mo) {
    const id = Number(mo[1]);
    const o = await env.DB.prepare("SELECT * FROM orders WHERE id=? AND user_id=?").bind(id, s.userId).first<any>();
    if (!o) throw new HttpError(404, "not_found");
    if (!mo[3] && m === "GET") {
      const ev = await env.DB.prepare("SELECT to_status,created_at FROM order_events WHERE order_id=? ORDER BY id").bind(id).all();
      const pay = await env.DB.prepare("SELECT provider,amount,currency,status,created_at,paid_at FROM payments WHERE order_id=?").bind(id).all();
      return json({ order: o, events: ev.results, payments: pay.results });
    }
    if (mo[3] === "stats" && m === "GET") {
      const { results } = await env.DB.prepare("SELECT day,impressions,clicks,spend,results FROM campaign_stats WHERE order_id=? ORDER BY day").bind(id).all();
      return json({ stats: results }); // только реальные данные из площадки; пусто, пока их нет
    }
    if (mo[3] === "pay" && m === "POST") {
      if (!["draft", "awaiting_payment"].includes(o.status)) throw new HttpError(409, "bad_status");
      const b: any = await req.json().catch(() => ({}));
      if (!PROVIDERS.includes(b.provider)) throw new HttpError(400, "bad_provider");
      const ins = await env.DB.prepare("INSERT INTO payments (order_id,provider,amount,currency,status) VALUES (?,?,0,?, 'pending')").bind(id, b.provider, o.currency).run();
      const payId = Number(ins.meta.last_row_id); const sessionId = `p${payId}`;
      try {
        const inv = await createInvoice(env, b.provider, { sessionId, orderId: id, total: o.total_price, currency: o.currency }, new URL(req.url).origin);
        await env.DB.prepare("UPDATE payments SET amount=?, currency=?, provider_session_id=? WHERE id=?").bind(inv.amount, inv.currency, sessionId, payId).run();
        if (o.status === "draft") await setStatus(env, id, "awaiting_payment", `user:${s.tgId}`);
        return json({ invoice_link: inv.invoiceLink ?? null, payment_url: inv.payUrl ?? null });
      } catch (e) {
        await env.DB.prepare("UPDATE payments SET status='failed' WHERE id=?").bind(payId).run();
        throw e;
      }
    }
    if (mo[3] === "repeat" && m === "POST") {
      const r = await env.DB.prepare("INSERT INTO orders (user_id,platform,status,objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency) SELECT user_id,platform,'draft',objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency FROM orders WHERE id=?").bind(id).run();
      return json({ id: r.meta.last_row_id }, 201);
    }
  }
  if (path === "/api/tickets" && m === "POST") {
    const b: any = await req.json();
    const t = await env.DB.prepare("INSERT INTO tickets (user_id,subject) VALUES (?,?)").bind(s.userId, str(b.subject, 120)).run();
    await env.DB.prepare("INSERT INTO ticket_messages (ticket_id,author,body) VALUES (?, 'user', ?)").bind(t.meta.last_row_id, str(b.body, 2000)).run();
    return json({ id: t.meta.last_row_id }, 201);
  }
  throw new HttpError(404, "not_found");
}


// ===== routes/admin.ts =====

async function handleAdmin(req: Request, env: Env, s: Session, path: string): Promise<Response> {
  requireAdmin(s); const m = req.method;
  if (path === "/api/admin/orders" && m === "GET") {
    const st = new URL(req.url).searchParams.get("status");
    const q = "SELECT o.id,o.platform,o.status,o.total_price,o.commission,o.currency,o.created_at,u.username,u.tg_id FROM orders o JOIN users u ON u.id=o.user_id" + (st ? " WHERE o.status=?" : "") + " ORDER BY o.id DESC LIMIT 200";
    const { results } = await (st ? env.DB.prepare(q).bind(st) : env.DB.prepare(q)).all();
    return json({ orders: results });
  }
  const mo = path.match(/^\/api\/admin\/orders\/(\d+)(\/status)?$/);
  if (mo) {
    const id = Number(mo[1]);
    if (!mo[2] && m === "GET") {
      const o = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(id).first();
      if (!o) throw new HttpError(404, "not_found");
      const ev = await env.DB.prepare("SELECT actor,from_status,to_status,note,created_at FROM order_events WHERE order_id=? ORDER BY id").bind(id).all();
      return json({ order: o, events: ev.results });
    }
    if (mo[2] && m === "POST") {
      requireAdmin(s, ["owner", "manager"]);
      const b: any = await req.json();
      if (typeof b.status !== "string") throw new HttpError(400, "bad_input");
      if (b.external_campaign_id) await env.DB.prepare("UPDATE orders SET external_campaign_id=? WHERE id=?").bind(String(b.external_campaign_id).slice(0, 100), id).run();
      try { await setStatus(env, id, b.status, `admin:${s.tgId}`, typeof b.note === "string" ? b.note.slice(0, 500) : undefined); }
      catch (e) { throw new HttpError(409, String((e as Error).message)); }
      const o = await env.DB.prepare("SELECT u.tg_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?").bind(id).first<{ tg_id: number }>();
      if (o) await notifyUser(env, o.tg_id, `Статус заказа №${id}: ${b.status}`);
      return json({ ok: true });
    }
  }
  if (path === "/api/admin/stats" && m === "GET") {
    const r = await env.DB.prepare("SELECT COUNT(*) orders, COALESCE(SUM(CASE WHEN status NOT IN ('draft','awaiting_payment','failed','refunded') THEN total_price END),0) turnover, COALESCE(SUM(CASE WHEN status NOT IN ('draft','awaiting_payment','failed','refunded') THEN commission END),0) commission FROM orders").first();
    return json(r);
  }
  if (path === "/api/admin/platforms" && m === "GET") return json({ platforms: (await env.DB.prepare("SELECT * FROM platforms").all()).results });
  if (path === "/api/admin/platforms" && m === "POST") {
    requireAdmin(s, ["owner"]); const b: any = await req.json();
    await env.DB.prepare("UPDATE platforms SET enabled=?, commission_pct=?, min_daily_budget=? WHERE code=?")
      .bind(b.enabled ? 1 : 0, Number(b.commission_pct), Number(b.min_daily_budget), String(b.code)).run();
    return json({ ok: true }); // auto_launch включается только вручную после подключения адаптера
  }
  if (path === "/api/admin/admins" && m === "POST") {
    requireAdmin(s, ["owner"]); const b: any = await req.json();
    if (!["owner", "manager", "support"].includes(b.role) || !Number.isInteger(b.tg_id)) throw new HttpError(400, "bad_input");
    await env.DB.prepare("INSERT INTO admins (tg_id,role) VALUES (?,?) ON CONFLICT(tg_id) DO UPDATE SET role=?").bind(b.tg_id, b.role, b.role).run();
    return json({ ok: true });
  }
  throw new HttpError(404, "not_found");
}


// ===== index.ts =====

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url); const path = url.pathname;
    try {
      const ip = req.headers.get("cf-connecting-ip") || "x";
      if (path === "/api/health") return json({ ok: true });
      if (path === "/api/payments/webhook/crypto" && req.method === "POST") {
        const raw = await req.text();
        const ev = await parseCryptoWebhook(env, req, raw);
        if (ev) await settle(env, "crypto", ev);
        return json({ ok: true });
      }
      if (path.startsWith("/tg/") && req.method === "POST") return await botWebhook(req, env);
      if (path.startsWith("/api/")) {
        rateLimit(`ip:${ip}`, 120);
        const s = await authenticate(req, env);
        rateLimit(`u:${s.tgId}`, 60);
        return path.startsWith("/api/admin/") ? await handleAdmin(req, env, s, path) : await handleClient(req, env, s, path);
      }
      const pg = PAGES[path]; if (pg) return new Response(pg[0], { headers: { "content-type": pg[1] } });
      return new Response("Not found", { status: 404 });
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status);
      console.error(e); return json({ error: "internal" }, 500);
    }
  },
};

async function botWebhook(req: Request, env: Env): Promise<Response> {
  if (!safeEqual(req.headers.get("x-telegram-bot-api-secret-token") || "", env.WEBHOOK_SECRET || "-")) throw new HttpError(401, "bad_secret");
  const u: any = await req.json(); const origin = new URL(req.url).origin;
  if (u.pre_checkout_query) { // Stars: ответить нужно за 10 секунд
    const q = u.pre_checkout_query;
    const p = await env.DB.prepare("SELECT p.amount,p.currency,p.status,o.status AS ost FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.provider_session_id=? AND p.provider='stars'").bind(q.invoice_payload).first<any>();
    const ok = !!p && p.status === "pending" && p.ost === "awaiting_payment" && q.currency === "XTR" && p.amount === q.total_amount;
    await tg(env, "answerPreCheckoutQuery", ok ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: "Счёт недействителен. Создайте оплату заново." });
    return json({ ok: true });
  }
  const msg = u.message;
  if (msg?.successful_payment) {
    const sp = msg.successful_payment;
    await settle(env, "stars", { eventId: `stars:${sp.telegram_payment_charge_id}`, sessionId: sp.invoice_payload, amount: sp.total_amount, currency: sp.currency });
  } else if (msg?.text?.startsWith("/admin")) {
    const id = msg.from?.id;
    if (env.ADMIN_BOOTSTRAP_TG_ID && String(id) === env.ADMIN_BOOTSTRAP_TG_ID)
      await env.DB.prepare("INSERT OR IGNORE INTO admins (tg_id, role) VALUES (?, 'owner')").bind(id).run();
    const a = await env.DB.prepare("SELECT role FROM admins WHERE tg_id=?").bind(id).first();
    if (!a) await notifyUser(env, msg.chat.id, "Нет доступа.");
    else await tg(env, "sendMessage", { chat_id: msg.chat.id, text: "Админ-панель V-ONE TARGET", reply_markup: { inline_keyboard: [[{ text: "Открыть админку", web_app: { url: origin + "/admin.html" } }]] } });
  } else if (msg?.text?.startsWith("/start")) {
    await tg(env, "sendMessage", { chat_id: msg.chat.id, text: "V-ONE TARGET: запустите рекламу в Instagram, Facebook, Google и Telegram за несколько шагов.",
      reply_markup: { inline_keyboard: [[{ text: "Создать рекламу", web_app: { url: origin } }]] } });
  } else if (msg) await notifyUser(env, msg.chat.id, "Нажмите /start, чтобы открыть конструктор рекламы.");
  return json({ ok: true });
}

// ===== static pages =====
const PAGES: Record<string, [string, string]> = {
 "/": ["<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><title>V-ONE TARGET</title>\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<link rel=\"stylesheet\" href=\"/app.css\"><script src=\"https://telegram.org/js/telegram-web-app.js\"></script></head>\n<body><header><div class=\"logo\">V-ONE <b>TARGET</b></div></header><main id=\"v\"></main>\n<nav><button data-t=\"new\" aria-current=\"page\">Создать</button><button data-t=\"orders\">Заказы</button><button data-t=\"help\">Поддержка</button></nav>\n<script>\nconst tg=window.Telegram?.WebApp;tg?.ready();tg?.expand();\nconst $=s=>document.querySelector(s),V=$('#v');\nconst esc=s=>String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nasync function api(p,o={}){const r=await fetch('/api'+p,{...o,headers:{'content-type':'application/json',authorization:'tma '+(tg?.initData||'')},body:o.body?JSON.stringify(o.body):undefined});\n const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'error');return d}\nconst ERR={unauthorized:'Откройте приложение через Telegram-бота.',platform_unavailable:'Эта площадка пока недоступна.',daily_budget_below_minimum:'Дневной бюджет ниже минимального.',bad_url:'Проверьте ссылку: нужен адрес вида https://…',bad_input:'Проверьте заполнение полей.',stars_rate_not_configured:'Оплата Stars ещё не настроена.',crypto_not_configured:'Оплата криптой ещё не настроена.',provider_error:'Платёжный сервис не ответил. Попробуйте ещё раз.',bad_status:'Этот заказ уже оплачен или обрабатывается.',rate_limited:'Слишком много запросов. Подождите минуту.',bad_age_range:'Возраст: от 18 до 65 лет.'};\nconst FLD={'geo.country':'Страна','geo.region':'Регион','geo.city':'Город','audience.language':'Язык (до 40 символов)','audience.interests':'Интересы (каждый до 100 символов)','creative.headline':'Заголовок (до 80 символов)','creative.text':'Текст (до 500 символов)','creative.link':'Ссылка (нужен адрес https://…)','creative.image_url':'Ссылка на изображение'};\nconst em=e=>e.message.indexOf('bad_input:')===0?('Проверьте поле: '+(FLD[e.message.slice(10)]||e.message.slice(10))):ERR[e.message]||'Не получилось. Попробуйте ещё раз.';\nconst OBJ=[['traffic','Переходы по ссылке'],['website_visits','Посещения сайта'],['subscribers','Подписки'],['reach','Охват'],['engagement','Вовлечённость']];\nconst ST={draft:'Черновик',awaiting_payment:'Ждёт оплаты',paid:'Оплачен',in_review:'На проверке',approved:'Одобрен',launching:'Запускается',active:'Идёт показ',paused:'Пауза',completed:'Завершён',rejected:'Отклонён',failed:'Ошибка',refunded:'Возврат'};\nlet S={step:0,platforms:[],o:{platform:'',objective:'',geo:{country:'',region:'',city:'',radius_km:null},audience:{age_min:18,age_max:45,language:'',interests:[]},daily_budget:10,days:7,creative:{headline:'',text:'',link:'',image_url:''}},quote:null,err:''};\nconst STEPS=['Площадка','География','Аудитория','Цель','Бюджет','Объявление','Проверка'];\nconst bar=()=>`<div class=\"steps\">${STEPS.map((_,i)=>`<i class=\"${i<=S.step?'on':''}\"></i>`).join('')}</div>`;\nconst nav=(back=true,next='Далее')=>`<button class=\"btn\" id=\"nx\">${next}</button>${back&&S.step?'<button class=\"btn ghost\" id=\"bk\">Назад</button>':''}`;\nconst go=d=>{S.step+=d;S.err='';render()};\nfunction wire(valid){const n=$('#nx'),b=$('#bk');if(n)n.onclick=()=>{const e=valid?valid():'';if(e){S.err=e;render()}else if(S.step===6)submit();else go(1)};if(b)b.onclick=()=>go(-1)}\nfunction bind(id,fn){const el=$('#'+id);if(el)el.oninput=()=>fn(el.value)}\nasync function wizard(){\n if(!S.platforms.length){try{S.platforms=(await api('/platforms')).platforms}catch(e){V.innerHTML=`<p class=\"err\">${em(e)}</p>`;return}}\n const o=S.o;let h=bar()+`<h2>${STEPS[S.step]}</h2>`,valid;\n if(S.step===0){h+='<p class=\"sub\">Где показывать рекламу</p>';\n  h+=S.platforms.length?S.platforms.map(p=>`<button class=\"opt\" data-p=\"${p.code}\" aria-pressed=\"${o.platform===p.code}\">${esc(p.title)}<span class=\"mut\">от ${p.min_daily_budget} ${p.currency}/день</span></button>`).join(''):'<p class=\"mut\">Площадки пока не включены администратором.</p>';\n  valid=()=>o.platform?'':'Выберите площадку'}\n if(S.step===1){h+=`<p class=\"sub\">Укажите только то, что поддерживает выбранная площадка</p><label>Страна</label><input id=\"c\" value=\"${esc(o.geo.country)}\"><label>Область / регион</label><input id=\"r\" value=\"${esc(o.geo.region)}\"><label>Город</label><input id=\"ci\" value=\"${esc(o.geo.city)}\"><label>Радиус, км (если есть город)</label><input id=\"rd\" type=\"number\" min=\"1\" max=\"80\" value=\"${o.geo.radius_km??''}\">`;\n  valid=()=>o.geo.country.trim()?'':'Укажите страну'}\n if(S.step===2){h+=`<div class=\"row\"><div><label>Возраст от</label><input id=\"a1\" type=\"number\" min=\"18\" max=\"65\" value=\"${o.audience.age_min}\"></div><div><label>до</label><input id=\"a2\" type=\"number\" min=\"18\" max=\"65\" value=\"${o.audience.age_max}\"></div></div><label>Язык (например ru)</label><input id=\"lg\" value=\"${esc(o.audience.language)}\"><label>Интересы через запятую</label><input id=\"in\" value=\"${esc(o.audience.interests.join(', '))}\">`;\n  valid=()=>o.audience.age_min>=18&&o.audience.age_max<=65&&o.audience.age_min<=o.audience.age_max?'':'Возраст: от 18 до 65 лет'}\n if(S.step===3){h+=OBJ.map(([k,t])=>`<button class=\"opt\" data-o=\"${k}\" aria-pressed=\"${o.objective===k}\">${t}</button>`).join('');valid=()=>o.objective?'':'Выберите цель'}\n if(S.step===4){h+=`<div class=\"row\"><div><label>Бюджет в день</label><input id=\"db\" type=\"number\" min=\"1\" value=\"${o.daily_budget}\"></div><div><label>Дней</label><input id=\"dy\" type=\"number\" min=\"1\" max=\"90\" value=\"${o.days}\"></div></div><div class=\"card sum\" id=\"q\"><span class=\"mut\">Расчёт…</span></div>`;valid=()=>S.quote?'':'Проверьте бюджет'}\n if(S.step===5){const c=o.creative;h+=`<label>Заголовок</label><input id=\"h\" maxlength=\"80\" value=\"${esc(c.headline)}\"><label>Текст</label><textarea id=\"t\" rows=\"4\" maxlength=\"500\">${esc(c.text)}</textarea><label>Ссылка</label><input id=\"l\" type=\"url\" placeholder=\"https://\" value=\"${esc(c.link)}\"><label>Ссылка на изображение (необязательно)</label><input id=\"im\" type=\"url\" value=\"${esc(c.image_url)}\"><label>Предпросмотр</label>${preview()}`;\n  valid=()=>c.headline.trim()&&c.text.trim()&&/^https?:\\/\\//.test(c.link)?'':'Заполните заголовок, текст и ссылку'}\n if(S.step===6){h+=preview()+`<div class=\"card sum\" style=\"margin-top:12px\">${sum()}</div>`}\n V.innerHTML=h+(S.err?`<p class=\"err\">${esc(S.err)}</p>`:'')+nav(true,S.step===6?'Оформить заказ':'Далее');wire(valid);\n V.querySelectorAll('[data-p]').forEach(b=>b.onclick=()=>{o.platform=b.dataset.p;render()});\n V.querySelectorAll('[data-o]').forEach(b=>b.onclick=()=>{o.objective=b.dataset.o;render()});\n bind('c',v=>o.geo.country=v);bind('r',v=>o.geo.region=v);bind('ci',v=>o.geo.city=v);bind('rd',v=>o.geo.radius_km=v?+v:null);\n bind('a1',v=>o.audience.age_min=+v);bind('a2',v=>o.audience.age_max=+v);bind('lg',v=>o.audience.language=v);bind('in',v=>o.audience.interests=v.split(',').map(s=>s.trim()).filter(Boolean));\n bind('h',v=>{o.creative.headline=v;pv()});bind('t',v=>{o.creative.text=v;pv()});bind('l',v=>o.creative.link=v);bind('im',v=>{o.creative.image_url=v;pv()});\n if(S.step===4){const upd=async()=>{try{S.quote=await api('/quote',{method:'POST',body:{platform:o.platform,daily_budget:o.daily_budget,days:o.days}});$('#q').innerHTML=sum(true)}catch(e){S.quote=null;$('#q').innerHTML=`<span class=\"err\">${em(e)}</span>`}};\n  bind('db',v=>{o.daily_budget=+v;upd()});bind('dy',v=>{o.days=+v;upd()});upd()}\n}\nconst preview=()=>{const c=S.o.creative;return`<div class=\"ad\" id=\"pv\">${c.image_url?`<img src=\"${esc(c.image_url)}\" alt=\"\">`:''}<div><b>${esc(c.headline)||'Заголовок'}</b><span>${esc(c.text)||'Текст объявления'}</span><br><small>${esc(c.link)}</small></div></div>`};\nconst pv=()=>{const e=$('#pv');if(e)e.outerHTML=preview()};\nconst sum=(only)=>{const q=S.quote;if(!q)return'';const cur=q.currency;return`<div><span>Рекламный бюджет</span><span>${q.adBudget} ${cur}</span></div><div><span class=\"mut\">Комиссия сервиса</span><span>${q.commission} ${cur}</span></div><div class=\"t\"><span>Итого</span><span>${q.total} ${cur}</span></div>`};\nasync function submit(){const b=$('#nx');b.disabled=true;const o=S.o,a=o.audience;\n try{const r=await api('/orders',{method:'POST',body:{platform:o.platform,objective:o.objective,geo:{...o.geo,radius_km:o.geo.city?o.geo.radius_km:null},audience:a,daily_budget:o.daily_budget,days:o.days,creative:{...o.creative,image_url:o.creative.image_url||null}}});\n  S.step=0;choosePay(r.id);return\n }catch(e){S.err=em(e);b.disabled=false;render()}}\nasync function orders(){V.innerHTML='<h2>Мои заказы</h2><p class=\"mut\">Загрузка…</p>';\n try{const {orders}=await api('/orders');V.innerHTML='<h2>Мои заказы</h2>'+(orders.length?orders.map(o=>`<div class=\"card\"><div class=\"row\" style=\"align-items:center\"><b>№${o.id} · ${esc(o.platform)}</b><span class=\"pill\" style=\"flex:0\">${ST[o.status]||o.status}</span></div><div class=\"mut\" style=\"margin:6px 0\">${o.total_price} ${o.currency} · ${o.days} дн. · комиссия ${o.commission}</div><button class=\"btn ghost\" data-r=\"${o.id}\">Повторить заказ</button>${['draft','awaiting_payment'].includes(o.status)?`<button class=\"btn\" data-pay=\"${o.id}\">Оплатить</button>`:''}</div>`).join(''):'<p class=\"sub\">Заказов пока нет. Создайте первую рекламу.</p>');\n  V.querySelectorAll('[data-r]').forEach(b=>b.onclick=async()=>{await api(`/orders/${b.dataset.r}/repeat`,{method:'POST'});orders()});\n  V.querySelectorAll('[data-pay]').forEach(b=>b.onclick=()=>choosePay(b.dataset.pay));\n }catch(e){V.innerHTML=`<p class=\"err\">${em(e)}</p>`}}\nfunction choosePay(id){V.innerHTML='<h2>Оплата заказа №'+esc(id)+'</h2><p class=\"sub\">Выберите способ оплаты</p><button class=\"btn\" data-m=\"stars\">Telegram Stars</button><button class=\"btn\" data-m=\"crypto\">Криптовалюта (USDT, TON, BTC)</button><div id=\"pm\"></div><button class=\"btn ghost\" id=\"pl\">Оплатить позже</button>';\n V.querySelectorAll('[data-m]').forEach(b=>b.onclick=()=>pay(id,b.dataset.m));$('#pl').onclick=()=>tab('orders')}\nasync function pay(id,provider){const pm=$('#pm');pm.innerHTML='<p class=\"mut\">Создаём счёт…</p>';\n try{const p=await api('/orders/'+id+'/pay',{method:'POST',body:{provider}});\n  if(p.invoice_link&&tg?.openInvoice){tg.openInvoice(p.invoice_link,st=>{if(st==='paid'){tab('orders')}else if(st==='failed'){pm.innerHTML='<p class=\"err\">Оплата не прошла. Попробуйте ещё раз.</p>'}else{pm.innerHTML=''}})}\n  else if(p.payment_url){tg?.openTelegramLink&&p.payment_url.indexOf('https://t.me/')===0?tg.openTelegramLink(p.payment_url):(tg?.openLink?tg.openLink(p.payment_url):location.href=p.payment_url);pm.innerHTML='<p class=\"mut\">После оплаты откройте раздел «Заказы» — статус обновится автоматически.</p>'}\n  else pm.innerHTML='<p class=\"err\">Не удалось открыть оплату.</p>'\n }catch(e){pm.innerHTML='<p class=\"err\">'+esc(em(e))+'</p>'}}\nfunction help(){V.innerHTML=`<h2>Поддержка</h2><p class=\"sub\">Опишите вопрос — ответим в Telegram.</p><label>Тема</label><input id=\"s\" maxlength=\"120\"><label>Сообщение</label><textarea id=\"m\" rows=\"5\" maxlength=\"2000\"></textarea><div id=\"hm\"></div><button class=\"btn\" id=\"sd\">Отправить</button>`;\n $('#sd').onclick=async()=>{try{await api('/tickets',{method:'POST',body:{subject:$('#s').value,body:$('#m').value}});$('#hm').innerHTML='<p class=\"ok\">Обращение отправлено</p>'}catch(e){$('#hm').innerHTML=`<p class=\"err\">${em(e)}</p>`}}}\nfunction render(){S.tab==='orders'?orders():S.tab==='help'?help():wizard()}\nfunction tab(t){S.tab=t;document.querySelectorAll('nav button').forEach(b=>b.toggleAttribute('aria-current',b.dataset.t===t));if(t==='new')S.step=0;render()}\ndocument.querySelectorAll('nav button').forEach(b=>b.onclick=()=>tab(b.dataset.t));\nif(new URLSearchParams(location.search).get('paid'))tab('orders');else tab('new');\n</script></body></html>\n", "text/html; charset=utf-8"],
 "/index.html": ["<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><title>V-ONE TARGET</title>\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<link rel=\"stylesheet\" href=\"/app.css\"><script src=\"https://telegram.org/js/telegram-web-app.js\"></script></head>\n<body><header><div class=\"logo\">V-ONE <b>TARGET</b></div></header><main id=\"v\"></main>\n<nav><button data-t=\"new\" aria-current=\"page\">Создать</button><button data-t=\"orders\">Заказы</button><button data-t=\"help\">Поддержка</button></nav>\n<script>\nconst tg=window.Telegram?.WebApp;tg?.ready();tg?.expand();\nconst $=s=>document.querySelector(s),V=$('#v');\nconst esc=s=>String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nasync function api(p,o={}){const r=await fetch('/api'+p,{...o,headers:{'content-type':'application/json',authorization:'tma '+(tg?.initData||'')},body:o.body?JSON.stringify(o.body):undefined});\n const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'error');return d}\nconst ERR={unauthorized:'Откройте приложение через Telegram-бота.',platform_unavailable:'Эта площадка пока недоступна.',daily_budget_below_minimum:'Дневной бюджет ниже минимального.',bad_url:'Проверьте ссылку: нужен адрес вида https://…',bad_input:'Проверьте заполнение полей.',stars_rate_not_configured:'Оплата Stars ещё не настроена.',crypto_not_configured:'Оплата криптой ещё не настроена.',provider_error:'Платёжный сервис не ответил. Попробуйте ещё раз.',bad_status:'Этот заказ уже оплачен или обрабатывается.',rate_limited:'Слишком много запросов. Подождите минуту.',bad_age_range:'Возраст: от 18 до 65 лет.'};\nconst FLD={'geo.country':'Страна','geo.region':'Регион','geo.city':'Город','audience.language':'Язык (до 40 символов)','audience.interests':'Интересы (каждый до 100 символов)','creative.headline':'Заголовок (до 80 символов)','creative.text':'Текст (до 500 символов)','creative.link':'Ссылка (нужен адрес https://…)','creative.image_url':'Ссылка на изображение'};\nconst em=e=>e.message.indexOf('bad_input:')===0?('Проверьте поле: '+(FLD[e.message.slice(10)]||e.message.slice(10))):ERR[e.message]||'Не получилось. Попробуйте ещё раз.';\nconst OBJ=[['traffic','Переходы по ссылке'],['website_visits','Посещения сайта'],['subscribers','Подписки'],['reach','Охват'],['engagement','Вовлечённость']];\nconst ST={draft:'Черновик',awaiting_payment:'Ждёт оплаты',paid:'Оплачен',in_review:'На проверке',approved:'Одобрен',launching:'Запускается',active:'Идёт показ',paused:'Пауза',completed:'Завершён',rejected:'Отклонён',failed:'Ошибка',refunded:'Возврат'};\nlet S={step:0,platforms:[],o:{platform:'',objective:'',geo:{country:'',region:'',city:'',radius_km:null},audience:{age_min:18,age_max:45,language:'',interests:[]},daily_budget:10,days:7,creative:{headline:'',text:'',link:'',image_url:''}},quote:null,err:''};\nconst STEPS=['Площадка','География','Аудитория','Цель','Бюджет','Объявление','Проверка'];\nconst bar=()=>`<div class=\"steps\">${STEPS.map((_,i)=>`<i class=\"${i<=S.step?'on':''}\"></i>`).join('')}</div>`;\nconst nav=(back=true,next='Далее')=>`<button class=\"btn\" id=\"nx\">${next}</button>${back&&S.step?'<button class=\"btn ghost\" id=\"bk\">Назад</button>':''}`;\nconst go=d=>{S.step+=d;S.err='';render()};\nfunction wire(valid){const n=$('#nx'),b=$('#bk');if(n)n.onclick=()=>{const e=valid?valid():'';if(e){S.err=e;render()}else if(S.step===6)submit();else go(1)};if(b)b.onclick=()=>go(-1)}\nfunction bind(id,fn){const el=$('#'+id);if(el)el.oninput=()=>fn(el.value)}\nasync function wizard(){\n if(!S.platforms.length){try{S.platforms=(await api('/platforms')).platforms}catch(e){V.innerHTML=`<p class=\"err\">${em(e)}</p>`;return}}\n const o=S.o;let h=bar()+`<h2>${STEPS[S.step]}</h2>`,valid;\n if(S.step===0){h+='<p class=\"sub\">Где показывать рекламу</p>';\n  h+=S.platforms.length?S.platforms.map(p=>`<button class=\"opt\" data-p=\"${p.code}\" aria-pressed=\"${o.platform===p.code}\">${esc(p.title)}<span class=\"mut\">от ${p.min_daily_budget} ${p.currency}/день</span></button>`).join(''):'<p class=\"mut\">Площадки пока не включены администратором.</p>';\n  valid=()=>o.platform?'':'Выберите площадку'}\n if(S.step===1){h+=`<p class=\"sub\">Укажите только то, что поддерживает выбранная площадка</p><label>Страна</label><input id=\"c\" value=\"${esc(o.geo.country)}\"><label>Область / регион</label><input id=\"r\" value=\"${esc(o.geo.region)}\"><label>Город</label><input id=\"ci\" value=\"${esc(o.geo.city)}\"><label>Радиус, км (если есть город)</label><input id=\"rd\" type=\"number\" min=\"1\" max=\"80\" value=\"${o.geo.radius_km??''}\">`;\n  valid=()=>o.geo.country.trim()?'':'Укажите страну'}\n if(S.step===2){h+=`<div class=\"row\"><div><label>Возраст от</label><input id=\"a1\" type=\"number\" min=\"18\" max=\"65\" value=\"${o.audience.age_min}\"></div><div><label>до</label><input id=\"a2\" type=\"number\" min=\"18\" max=\"65\" value=\"${o.audience.age_max}\"></div></div><label>Язык (например ru)</label><input id=\"lg\" value=\"${esc(o.audience.language)}\"><label>Интересы через запятую</label><input id=\"in\" value=\"${esc(o.audience.interests.join(', '))}\">`;\n  valid=()=>o.audience.age_min>=18&&o.audience.age_max<=65&&o.audience.age_min<=o.audience.age_max?'':'Возраст: от 18 до 65 лет'}\n if(S.step===3){h+=OBJ.map(([k,t])=>`<button class=\"opt\" data-o=\"${k}\" aria-pressed=\"${o.objective===k}\">${t}</button>`).join('');valid=()=>o.objective?'':'Выберите цель'}\n if(S.step===4){h+=`<div class=\"row\"><div><label>Бюджет в день</label><input id=\"db\" type=\"number\" min=\"1\" value=\"${o.daily_budget}\"></div><div><label>Дней</label><input id=\"dy\" type=\"number\" min=\"1\" max=\"90\" value=\"${o.days}\"></div></div><div class=\"card sum\" id=\"q\"><span class=\"mut\">Расчёт…</span></div>`;valid=()=>S.quote?'':'Проверьте бюджет'}\n if(S.step===5){const c=o.creative;h+=`<label>Заголовок</label><input id=\"h\" maxlength=\"80\" value=\"${esc(c.headline)}\"><label>Текст</label><textarea id=\"t\" rows=\"4\" maxlength=\"500\">${esc(c.text)}</textarea><label>Ссылка</label><input id=\"l\" type=\"url\" placeholder=\"https://\" value=\"${esc(c.link)}\"><label>Ссылка на изображение (необязательно)</label><input id=\"im\" type=\"url\" value=\"${esc(c.image_url)}\"><label>Предпросмотр</label>${preview()}`;\n  valid=()=>c.headline.trim()&&c.text.trim()&&/^https?:\\/\\//.test(c.link)?'':'Заполните заголовок, текст и ссылку'}\n if(S.step===6){h+=preview()+`<div class=\"card sum\" style=\"margin-top:12px\">${sum()}</div>`}\n V.innerHTML=h+(S.err?`<p class=\"err\">${esc(S.err)}</p>`:'')+nav(true,S.step===6?'Оформить заказ':'Далее');wire(valid);\n V.querySelectorAll('[data-p]').forEach(b=>b.onclick=()=>{o.platform=b.dataset.p;render()});\n V.querySelectorAll('[data-o]').forEach(b=>b.onclick=()=>{o.objective=b.dataset.o;render()});\n bind('c',v=>o.geo.country=v);bind('r',v=>o.geo.region=v);bind('ci',v=>o.geo.city=v);bind('rd',v=>o.geo.radius_km=v?+v:null);\n bind('a1',v=>o.audience.age_min=+v);bind('a2',v=>o.audience.age_max=+v);bind('lg',v=>o.audience.language=v);bind('in',v=>o.audience.interests=v.split(',').map(s=>s.trim()).filter(Boolean));\n bind('h',v=>{o.creative.headline=v;pv()});bind('t',v=>{o.creative.text=v;pv()});bind('l',v=>o.creative.link=v);bind('im',v=>{o.creative.image_url=v;pv()});\n if(S.step===4){const upd=async()=>{try{S.quote=await api('/quote',{method:'POST',body:{platform:o.platform,daily_budget:o.daily_budget,days:o.days}});$('#q').innerHTML=sum(true)}catch(e){S.quote=null;$('#q').innerHTML=`<span class=\"err\">${em(e)}</span>`}};\n  bind('db',v=>{o.daily_budget=+v;upd()});bind('dy',v=>{o.days=+v;upd()});upd()}\n}\nconst preview=()=>{const c=S.o.creative;return`<div class=\"ad\" id=\"pv\">${c.image_url?`<img src=\"${esc(c.image_url)}\" alt=\"\">`:''}<div><b>${esc(c.headline)||'Заголовок'}</b><span>${esc(c.text)||'Текст объявления'}</span><br><small>${esc(c.link)}</small></div></div>`};\nconst pv=()=>{const e=$('#pv');if(e)e.outerHTML=preview()};\nconst sum=(only)=>{const q=S.quote;if(!q)return'';const cur=q.currency;return`<div><span>Рекламный бюджет</span><span>${q.adBudget} ${cur}</span></div><div><span class=\"mut\">Комиссия сервиса</span><span>${q.commission} ${cur}</span></div><div class=\"t\"><span>Итого</span><span>${q.total} ${cur}</span></div>`};\nasync function submit(){const b=$('#nx');b.disabled=true;const o=S.o,a=o.audience;\n try{const r=await api('/orders',{method:'POST',body:{platform:o.platform,objective:o.objective,geo:{...o.geo,radius_km:o.geo.city?o.geo.radius_km:null},audience:a,daily_budget:o.daily_budget,days:o.days,creative:{...o.creative,image_url:o.creative.image_url||null}}});\n  S.step=0;choosePay(r.id);return\n }catch(e){S.err=em(e);b.disabled=false;render()}}\nasync function orders(){V.innerHTML='<h2>Мои заказы</h2><p class=\"mut\">Загрузка…</p>';\n try{const {orders}=await api('/orders');V.innerHTML='<h2>Мои заказы</h2>'+(orders.length?orders.map(o=>`<div class=\"card\"><div class=\"row\" style=\"align-items:center\"><b>№${o.id} · ${esc(o.platform)}</b><span class=\"pill\" style=\"flex:0\">${ST[o.status]||o.status}</span></div><div class=\"mut\" style=\"margin:6px 0\">${o.total_price} ${o.currency} · ${o.days} дн. · комиссия ${o.commission}</div><button class=\"btn ghost\" data-r=\"${o.id}\">Повторить заказ</button>${['draft','awaiting_payment'].includes(o.status)?`<button class=\"btn\" data-pay=\"${o.id}\">Оплатить</button>`:''}</div>`).join(''):'<p class=\"sub\">Заказов пока нет. Создайте первую рекламу.</p>');\n  V.querySelectorAll('[data-r]').forEach(b=>b.onclick=async()=>{await api(`/orders/${b.dataset.r}/repeat`,{method:'POST'});orders()});\n  V.querySelectorAll('[data-pay]').forEach(b=>b.onclick=()=>choosePay(b.dataset.pay));\n }catch(e){V.innerHTML=`<p class=\"err\">${em(e)}</p>`}}\nfunction choosePay(id){V.innerHTML='<h2>Оплата заказа №'+esc(id)+'</h2><p class=\"sub\">Выберите способ оплаты</p><button class=\"btn\" data-m=\"stars\">Telegram Stars</button><button class=\"btn\" data-m=\"crypto\">Криптовалюта (USDT, TON, BTC)</button><div id=\"pm\"></div><button class=\"btn ghost\" id=\"pl\">Оплатить позже</button>';\n V.querySelectorAll('[data-m]').forEach(b=>b.onclick=()=>pay(id,b.dataset.m));$('#pl').onclick=()=>tab('orders')}\nasync function pay(id,provider){const pm=$('#pm');pm.innerHTML='<p class=\"mut\">Создаём счёт…</p>';\n try{const p=await api('/orders/'+id+'/pay',{method:'POST',body:{provider}});\n  if(p.invoice_link&&tg?.openInvoice){tg.openInvoice(p.invoice_link,st=>{if(st==='paid'){tab('orders')}else if(st==='failed'){pm.innerHTML='<p class=\"err\">Оплата не прошла. Попробуйте ещё раз.</p>'}else{pm.innerHTML=''}})}\n  else if(p.payment_url){tg?.openTelegramLink&&p.payment_url.indexOf('https://t.me/')===0?tg.openTelegramLink(p.payment_url):(tg?.openLink?tg.openLink(p.payment_url):location.href=p.payment_url);pm.innerHTML='<p class=\"mut\">После оплаты откройте раздел «Заказы» — статус обновится автоматически.</p>'}\n  else pm.innerHTML='<p class=\"err\">Не удалось открыть оплату.</p>'\n }catch(e){pm.innerHTML='<p class=\"err\">'+esc(em(e))+'</p>'}}\nfunction help(){V.innerHTML=`<h2>Поддержка</h2><p class=\"sub\">Опишите вопрос — ответим в Telegram.</p><label>Тема</label><input id=\"s\" maxlength=\"120\"><label>Сообщение</label><textarea id=\"m\" rows=\"5\" maxlength=\"2000\"></textarea><div id=\"hm\"></div><button class=\"btn\" id=\"sd\">Отправить</button>`;\n $('#sd').onclick=async()=>{try{await api('/tickets',{method:'POST',body:{subject:$('#s').value,body:$('#m').value}});$('#hm').innerHTML='<p class=\"ok\">Обращение отправлено</p>'}catch(e){$('#hm').innerHTML=`<p class=\"err\">${em(e)}</p>`}}}\nfunction render(){S.tab==='orders'?orders():S.tab==='help'?help():wizard()}\nfunction tab(t){S.tab=t;document.querySelectorAll('nav button').forEach(b=>b.toggleAttribute('aria-current',b.dataset.t===t));if(t==='new')S.step=0;render()}\ndocument.querySelectorAll('nav button').forEach(b=>b.onclick=()=>tab(b.dataset.t));\nif(new URLSearchParams(location.search).get('paid'))tab('orders');else tab('new');\n</script></body></html>\n", "text/html; charset=utf-8"],
 "/admin.html": ["<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><title>V-ONE TARGET · Админ</title><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><link rel=\"stylesheet\" href=\"/app.css\"><script src=\"https://telegram.org/js/telegram-web-app.js\"></script></head>\n<body><header><div class=\"logo\">V-ONE <b>TARGET</b> · админка</div></header><main id=\"v\" style=\"max-width:760px\"></main>\n<script>\nconst tg=window.Telegram?.WebApp;tg?.ready();const V=document.getElementById('v');\nconst esc=s=>String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nasync function api(p,o={}){const r=await fetch('/api/admin'+p,{...o,headers:{'content-type':'application/json',authorization:'tma '+(tg?.initData||'')},body:o.body?JSON.stringify(o.body):undefined});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'error');return d}\nconst NEXT={paid:[],in_review:['approved','rejected'],approved:['launching','active','rejected'],launching:['active','failed'],active:['paused','completed'],paused:['active','completed'],failed:['in_review','refunded'],rejected:['refunded']};\nasync function load(){try{const [st,{orders},{platforms}]=await Promise.all([api('/stats'),api('/orders'),api('/platforms')]);\n V.innerHTML=`<div class=\"card sum\"><div><span>Заказов</span><b>${st.orders}</b></div><div><span>Оборот</span><b>${st.turnover}</b></div><div><span>Комиссия</span><b>${st.commission}</b></div></div>\n <h2>Площадки</h2>${platforms.map(p=>`<div class=\"card\"><b>${esc(p.title)}</b> <span class=\"pill\">${p.enabled?'включена':'выключена'}</span><div class=\"row\"><div><label>Комиссия, %</label><input id=\"c-${p.code}\" type=\"number\" value=\"${p.commission_pct}\"></div><div><label>Мин. бюджет/день</label><input id=\"m-${p.code}\" type=\"number\" value=\"${p.min_daily_budget}\"></div></div><button class=\"btn ghost\" data-sv=\"${p.code}\" data-en=\"${p.enabled?0:1}\">${p.enabled?'Выключить':'Включить'} и сохранить</button></div>`).join('')}\n <h2>Заказы</h2>${orders.map(o=>`<div class=\"card\"><b>№${o.id} · ${esc(o.platform)}</b> <span class=\"pill\">${esc(o.status)}</span><div class=\"mut\">${esc(o.username?'@'+o.username:o.tg_id)} · ${o.total_price} ${o.currency}</div><div class=\"row\" style=\"margin-top:8px\">${(NEXT[o.status]||[]).map(s=>`<button class=\"btn ghost\" data-o=\"${o.id}\" data-s=\"${s}\">${s}</button>`).join('')}</div></div>`).join('')||'<p class=\"sub\">Заказов нет</p>'}`;\n V.querySelectorAll('[data-sv]').forEach(b=>b.onclick=async()=>{const c=b.dataset.sv;await api('/platforms',{method:'POST',body:{code:c,enabled:b.dataset.en==='1',commission_pct:+document.getElementById('c-'+c).value,min_daily_budget:+document.getElementById('m-'+c).value}});load()});\n V.querySelectorAll('[data-o]').forEach(b=>b.onclick=async()=>{const body={status:b.dataset.s};if(b.dataset.s==='active'){const id=prompt('ID кампании на площадке (из кабинета площадки):');if(!id)return;body.external_campaign_id=id}try{await api(`/orders/${b.dataset.o}/status`,{method:'POST',body});load()}catch(e){alert(e.message)}});\n}catch(e){V.innerHTML=`<p class=\"err\">${e.message==='forbidden'?'Нет доступа':'Откройте через Telegram-бота'}</p>`}}\nload();\n</script></body></html>\n", "text/html; charset=utf-8"],
 "/app.css": [":root{--bg:#07102a;--bg2:#0d1b42;--card:#112254;--line:#1e3573;--blue:#2f6bff;--cyan:#3dd6f5;--text:#f2f6ff;--mut:#93a6d6;--err:#ff6b7a;--ok:#4be0a6;color-scheme:dark}\n*{box-sizing:border-box;margin:0}\nhtml,body{background:var(--bg);color:var(--text);font:16px/1.45 \"Manrope\",system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;min-height:100%}\nbody{padding:env(safe-area-inset-top) 0 calc(76px + env(safe-area-inset-bottom));background:radial-gradient(120% 60% at 50% -10%,#14307a 0%,var(--bg) 60%)}\nheader{padding:20px 18px 6px}\n.logo{font-weight:800;letter-spacing:.02em;font-size:20px}.logo b{color:var(--cyan)}\nmain{padding:10px 16px;max-width:560px;margin:0 auto}\nh2{font-size:22px;margin:10px 0 4px}p.sub{color:var(--mut);margin-bottom:14px}\n.card{background:linear-gradient(180deg,var(--card),#0e1d49);border:1px solid var(--line);border-radius:18px;padding:14px;margin-bottom:12px}\n.opt{display:flex;align-items:center;justify-content:space-between;width:100%;text-align:left;color:inherit;background:var(--bg2);border:1.5px solid var(--line);border-radius:14px;padding:14px;margin-bottom:10px;font:inherit;transition:border-color .15s,background .15s}\n.opt[aria-pressed=true]{border-color:var(--cyan);background:#10306e}\nlabel{display:block;color:var(--mut);font-size:13px;margin:10px 0 5px}\ninput,textarea,select{width:100%;background:var(--bg2);color:var(--text);border:1.5px solid var(--line);border-radius:12px;padding:12px;font:inherit}\ninput:focus,textarea:focus,select:focus,button:focus-visible{outline:2px solid var(--cyan);outline-offset:1px}\n.row{display:flex;gap:10px}.row>*{flex:1}\n.btn{width:100%;border:0;border-radius:14px;padding:15px;font:inherit;font-weight:700;color:#fff;background:linear-gradient(90deg,var(--blue),#1fa8e8);margin-top:8px}\n.btn.ghost{background:transparent;border:1.5px solid var(--line);color:var(--text)}\n.btn:disabled{opacity:.5}\n.steps{display:flex;gap:5px;margin:6px 0 12px}.steps i{flex:1;height:4px;border-radius:3px;background:var(--line)}.steps i.on{background:var(--cyan)}\n.sum div{display:flex;justify-content:space-between;padding:6px 0}.sum .t{border-top:1px solid var(--line);margin-top:6px;padding-top:10px;font-weight:800;font-size:18px}\n.mut{color:var(--mut)}.err{color:var(--err);margin:8px 0}.ok{color:var(--ok)}\n.pill{font-size:12px;border-radius:20px;padding:3px 10px;background:#173a86;color:var(--cyan)}\n.ad{background:#fff;color:#12203f;border-radius:14px;overflow:hidden}.ad img{width:100%;display:block;max-height:220px;object-fit:cover}.ad div{padding:12px}.ad b{display:block;margin-bottom:4px}.ad small{color:#5b6b8c}\nnav{position:fixed;left:0;right:0;bottom:0;display:flex;background:#091539ee;backdrop-filter:blur(10px);border-top:1px solid var(--line);padding-bottom:env(safe-area-inset-bottom)}\nnav button{flex:1;background:none;border:0;color:var(--mut);padding:14px 4px;font:inherit;font-weight:600}nav button[aria-current=page]{color:var(--cyan)}\n@media(prefers-reduced-motion:reduce){*{transition:none!important}}\n", "text/css; charset=utf-8"],
};
