// V-ONE TARGET — единый файл Worker (без папок, чтобы загружать с телефона)
// Оплата: Telegram Stars (XTR) + криптовалюта через Crypto Pay (@CryptoBot).

// ===== types.ts =====
interface Env {
  DB: D1Database;
  BOT_TOKEN: string; WEBHOOK_SECRET: string;
  ADMIN_BOOTSTRAP_TG_ID?: string;
  // --- Telegram Stars ---
  STARS_PER_UNIT?: string;          // сколько Stars за 1 единицу валюты заказа (например за 1 USD). Без него Stars отключены.
  STARS_INVOICE_TTL_SEC?: string;   // срок жизни неоплаченного счёта Stars, по умолчанию 86400
  // --- Crypto Pay ---
  CRYPTO_PAY_TOKEN?: string;        // secret: токен приложения из @CryptoBot → Crypto Pay → My Apps
  CRYPTO_PAY_API?: string;          // по умолчанию https://pay.crypt.bot/api (тест: https://testnet-pay.crypt.bot/api)
  CRYPTO_ACCEPTED_ASSETS?: string;  // например "USDT,TON,BTC,ETH,LTC,USDC"; пусто — все доступные
  CRYPTO_INVOICE_TTL_SEC?: string;  // срок жизни крипто-счёта, по умолчанию 3600
}
interface TgUser { id: number; username?: string; first_name?: string; language_code?: string }
class HttpError extends Error { constructor(public status: number, public code: string) { super(code); } }
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
/** Безопасный разбор JSON-тела: ошибка формата -> 400, а не 500. */
async function readJson(req: Request, optional = false): Promise<any> {
  const t = await req.text();
  if (!t.trim()) { if (optional) return {}; throw new HttpError(400, "bad_json"); }
  try { const v = JSON.parse(t); if (v === null || typeof v !== "object" || Array.isArray(v)) throw 0; return v; }
  catch { throw new HttpError(400, "bad_json"); }
}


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
async function upsertUser(env: Env, u: TgUser): Promise<number> {
  await env.DB.prepare(
    "INSERT INTO users (tg_id, username, first_name, language) VALUES (?1,?2,?3,?4) ON CONFLICT(tg_id) DO UPDATE SET username=?2, first_name=?3")
    .bind(u.id, u.username ?? null, u.first_name ?? null, u.language_code ?? "ru").run();
  const user = await env.DB.prepare("SELECT id FROM users WHERE tg_id=?").bind(u.id).first<{ id: number }>();
  return user!.id;
}
async function authenticate(req: Request, env: Env): Promise<Session> {
  const h = req.headers.get("authorization") || "";
  if (!h.startsWith("tma ")) throw new HttpError(401, "unauthorized");
  const u = await verifyInitData(h.slice(4), env.BOT_TOKEN);
  const userId = await upsertUser(env, u);
  if (env.ADMIN_BOOTSTRAP_TG_ID && String(u.id) === env.ADMIN_BOOTSTRAP_TG_ID)
    await env.DB.prepare("INSERT OR IGNORE INTO admins (tg_id, role) VALUES (?, 'owner')").bind(u.id).run();
  const adm = await env.DB.prepare("SELECT role FROM admins WHERE tg_id=?").bind(u.id).first<{ role: string }>();
  return { userId, tgId: u.id, adminRole: adm?.role ?? null };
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
interface TgResp { ok: boolean; result?: any; description?: string; error_code?: number }
async function tg(env: Env, method: string, body: unknown): Promise<TgResp> {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json().catch(() => ({ ok: false, description: "bad_response" }))) as TgResp;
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
/** Статусы, которые выставляет только система (оплата), но не админ вручную. */
const SYSTEM_ONLY_STATUSES = ["draft", "awaiting_payment", "paid"];
async function setStatus(env: Env, orderId: number, to: string, actor: string, note?: string) {
  const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first<{ status: string }>();
  if (!o) throw new Error("order_not_found");
  if (!(TRANSITIONS[o.status] || []).includes(to)) throw new Error(`bad_transition ${o.status}->${to}`);
  await env.DB.batch([
    env.DB.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").bind(to, orderId),
    env.DB.prepare("INSERT INTO order_events (order_id, actor, from_status, to_status, note) VALUES (?,?,?,?,?)").bind(orderId, actor, o.status, to, note ?? null),
  ]);
}
/**
 * После подтверждённой оплаты (заказ уже атомарно переведён в 'paid' в creditPayment):
 * попытка автозапуска, иначе — ручная проверка. Безопасно вызывать повторно: если заказ уже ушёл дальше 'paid', ничего не делает.
 */
async function afterPaid(env: Env, orderId: number) {
  const o = await env.DB.prepare("SELECT o.*, u.tg_id, p.auto_launch FROM orders o JOIN users u ON u.id=o.user_id JOIN platforms p ON p.code=o.platform WHERE o.id=?").bind(orderId).first<any>();
  if (!o || o.status !== "paid") return;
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


// ===== payments/payments.ts (Telegram Stars + Crypto Pay) =====
const PROVIDER_STARS = "telegram_stars";
const PROVIDER_CRYPTO = "cryptopay";
const STARS_CURRENCY = "XTR";
interface PaymentRow {
  id: number; order_id: number; provider: string; provider_session_id: string | null; amount: number; currency: string; status: string;
  created_at: string; paid_at: string | null; payload: string | null; user_tg_id: number | null; invoice_url: string | null;
  stars_rate: number | null; telegram_payment_charge_id: string | null; provider_payment_charge_id: string | null;
  paid_asset: string | null; paid_amount: string | null; note: string | null;
}
const posInt = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
const ageSec = (createdAt: string) => (Date.now() - Date.parse(createdAt.replace(" ", "T") + "Z")) / 1000;
const randHex = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)).buffer as ArrayBuffer);
const newPayload = (orderId: number) => `v1:${orderId}:${randHex(12)}`; // <= 128 байт, как требует Telegram
const validPayload = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128;

function starsRate(env: Env): number { const n = Number(env.STARS_PER_UNIT); return Number.isFinite(n) && n > 0 ? n : 0; }
/** Целое число Stars (округление вверх, минимум 1). */
function starsFor(total: number, rate: number): number { return Math.max(1, Math.ceil(Math.round(total * rate * 1000) / 1000)); }
const cryptoEnabled = (env: Env) => !!env.CRYPTO_PAY_TOKEN;

async function failPayment(env: Env, id: number, note: string) {
  await env.DB.prepare("UPDATE payments SET status='failed', note=? WHERE id=? AND status='pending'").bind(note, id).run();
}
async function moveToAwaitingPayment(env: Env, o: any, actor: string) {
  if (o.status === "draft") await setStatus(env, o.id, "awaiting_payment", actor, "invoice_created");
}

// ---------- Telegram Stars ----------
async function createStarsPayment(env: Env, o: any, s: Session) {
  const rate = starsRate(env);
  if (!rate) throw new HttpError(501, "stars_rate_not_configured");
  const stars = starsFor(o.total_price, rate);
  const ttl = posInt(env.STARS_INVOICE_TTL_SEC, 86400);
  const { results: old } = await env.DB.prepare("SELECT * FROM payments WHERE order_id=? AND provider=? AND status='pending' ORDER BY id DESC").bind(o.id, PROVIDER_STARS).all<PaymentRow>();
  for (const p of old) {
    const fresh = ageSec(p.created_at) < ttl - 60;
    if (fresh && p.amount === stars && p.invoice_url && p.user_tg_id === s.tgId) return { payment: p, stars, url: p.invoice_url };
    await failPayment(env, p.id, fresh ? "superseded" : "expired"); // старый счёт больше нельзя оплатить: pre_checkout его отклонит
  }
  const payload = newPayload(o.id);
  const ins = await env.DB.prepare("INSERT INTO payments (order_id,provider,amount,currency,payload,user_tg_id,stars_rate) VALUES (?,?,?,?,?,?,?)")
    .bind(o.id, PROVIDER_STARS, stars, STARS_CURRENCY, payload, s.tgId, rate).run();
  const paymentId = Number(ins.meta.last_row_id);
  let r: TgResp;
  try {
    r = await tg(env, "createInvoiceLink", {
      title: `Заказ №${o.id}`.slice(0, 32),
      description: `Реклама V-ONE TARGET, площадка: ${o.platform}`.slice(0, 255),
      payload, currency: STARS_CURRENCY, prices: [{ label: `Заказ №${o.id}`.slice(0, 32), amount: stars }],
    });
  } catch (e) { await failPayment(env, paymentId, "invoice_failed:network"); throw new HttpError(502, "invoice_failed"); }
  if (!r.ok || typeof r.result !== "string") {
    console.error("createInvoiceLink failed", r.description);
    await failPayment(env, paymentId, `invoice_failed:${String(r.description || "").slice(0, 120)}`);
    throw new HttpError(502, "invoice_failed");
  }
  await env.DB.prepare("UPDATE payments SET invoice_url=?, provider_session_id=? WHERE id=?").bind(r.result, payload, paymentId).run();
  await moveToAwaitingPayment(env, o, `user:${s.tgId}`);
  const payment = (await env.DB.prepare("SELECT * FROM payments WHERE id=?").bind(paymentId).first<PaymentRow>())!;
  return { payment, stars, url: r.result };
}

const findPaymentByPayload = (env: Env, provider: string, payload: string) =>
  env.DB.prepare("SELECT * FROM payments WHERE provider=? AND payload=?").bind(provider, payload).first<PaymentRow>();

/** pre_checkout_query: Telegram ждёт ответ не дольше 10 секунд. */
async function handlePreCheckout(env: Env, q: any) {
  const answer = (ok: boolean, error?: string) => tg(env, "answerPreCheckoutQuery",
    ok ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: error });
  try {
    if (q.currency !== STARS_CURRENCY) return await answer(false, "Неверная валюта платежа.");
    if (!validPayload(q.invoice_payload)) return await answer(false, "Счёт недействителен.");
    const p = await findPaymentByPayload(env, PROVIDER_STARS, q.invoice_payload);
    if (!p || p.status !== "pending") return await answer(false, "Счёт недействителен или уже оплачен. Откройте заказ и создайте новый счёт.");
    if (p.user_tg_id !== q.from?.id) return await answer(false, "Этот счёт выписан другому пользователю.");
    if (!Number.isInteger(q.total_amount) || q.total_amount !== p.amount) return await answer(false, "Сумма счёта изменилась. Создайте счёт заново.");
    if (ageSec(p.created_at) > posInt(env.STARS_INVOICE_TTL_SEC, 86400)) { await failPayment(env, p.id, "expired"); return await answer(false, "Срок счёта истёк. Создайте новый."); }
    const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(p.order_id).first<{ status: string }>();
    if (!o || !["draft", "awaiting_payment"].includes(o.status)) return await answer(false, "Заказ уже оплачен или недоступен для оплаты.");
    return await answer(true);
  } catch (e) {
    console.error("pre_checkout error", e);
    return await answer(false, "Временная ошибка. Попробуйте ещё раз через минуту.");
  }
}

/** successful_payment: единственное место, где Stars-платёж считается подтверждённым. Ошибки пробрасываются -> Telegram повторит доставку. */
async function handleSuccessfulPayment(env: Env, msg: any) {
  const sp = msg.successful_payment; const fromId = msg.from?.id;
  const charge = typeof sp.telegram_payment_charge_id === "string" ? sp.telegram_payment_charge_id : "";
  const info = `charge=${charge || "?"} user=${fromId} amount=${sp.total_amount} ${sp.currency}`;
  if (sp.currency !== STARS_CURRENCY || !charge || !validPayload(sp.invoice_payload)) {
    await notifyAdmins(env, `⚠️ Платёж с неверными данными. ${info}`); return;
  }
  const p = await findPaymentByPayload(env, PROVIDER_STARS, sp.invoice_payload);
  if (!p) { await notifyAdmins(env, `⚠️ Оплата Stars с неизвестным payload. ${info}`); return; }
  if (p.user_tg_id !== fromId || Number(sp.total_amount) !== p.amount) {
    await notifyAdmins(env, `⚠️ Оплата Stars не совпала со счётом (платёж #${p.id}, заказ №${p.order_id}, ожидалось ${p.amount} XTR от ${p.user_tg_id}). ${info}`); return;
  }
  const other = await env.DB.prepare("SELECT id FROM payments WHERE telegram_payment_charge_id=? AND id<>?").bind(charge, p.id).first();
  if (other) { await notifyAdmins(env, `⚠️ Повтор charge_id в другом платеже. ${info}`); return; }
  await creditPayment(env, p, { chargeId: charge, providerChargeId: typeof sp.provider_payment_charge_id === "string" ? sp.provider_payment_charge_id : null });
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id,provider) VALUES (?,?)").bind(`stars:${charge}`, PROVIDER_STARS).run();
}

async function refundStars(env: Env, p: PaymentRow): Promise<boolean> {
  if (!p.telegram_payment_charge_id || !p.user_tg_id) return false;
  const r = await tg(env, "refundStarPayment", { user_id: p.user_tg_id, telegram_payment_charge_id: p.telegram_payment_charge_id });
  if (!r.ok) console.error("refundStarPayment failed", r.description);
  return !!r.ok;
}

// ---------- Crypto Pay ----------
async function cryptoApi(env: Env, method: string, params: Record<string, unknown> = {}): Promise<any> {
  if (!env.CRYPTO_PAY_TOKEN) throw new HttpError(501, "crypto_not_configured");
  const base = (env.CRYPTO_PAY_API || "https://pay.crypt.bot/api").replace(/\/+$/, "");
  let d: any;
  try {
    const r = await fetch(`${base}/${method}`, { method: "POST", headers: { "content-type": "application/json", "Crypto-Pay-API-Token": env.CRYPTO_PAY_TOKEN }, body: JSON.stringify(params) });
    d = await r.json();
  } catch (e) { console.error("crypto api network", method, e); throw new HttpError(502, "invoice_failed"); }
  if (!d?.ok) { console.error("crypto api error", method, JSON.stringify(d?.error)); throw new HttpError(502, "invoice_failed"); }
  return d.result;
}

async function createCryptoPayment(env: Env, o: any, s: Session) {
  if (!cryptoEnabled(env)) throw new HttpError(501, "crypto_not_configured");
  const ttl = posInt(env.CRYPTO_INVOICE_TTL_SEC, 3600);
  const { results: old } = await env.DB.prepare("SELECT * FROM payments WHERE order_id=? AND provider=? AND status='pending' ORDER BY id DESC").bind(o.id, PROVIDER_CRYPTO).all<PaymentRow>();
  for (const p of old) {
    const age = ageSec(p.created_at);
    if (age < ttl - 120 && p.invoice_url && p.amount === o.total_price && p.currency === o.currency && p.user_tg_id === s.tgId) return { payment: p, url: p.invoice_url };
    if (age > ttl + 300) await failPayment(env, p.id, "expired"); // иначе оставляем pending: вдруг оплатили у самой границы
  }
  const payload = newPayload(o.id);
  const ins = await env.DB.prepare("INSERT INTO payments (order_id,provider,amount,currency,payload,user_tg_id) VALUES (?,?,?,?,?,?)")
    .bind(o.id, PROVIDER_CRYPTO, o.total_price, o.currency, payload, s.tgId).run();
  const paymentId = Number(ins.meta.last_row_id);
  const params: Record<string, unknown> = {
    currency_type: "fiat", fiat: o.currency, amount: String(o.total_price),
    description: `Заказ №${o.id} V-ONE TARGET`, payload, allow_comments: false, allow_anonymous: false, expires_in: ttl,
  };
  const assets = (env.CRYPTO_ACCEPTED_ASSETS || "").replace(/\s+/g, "");
  if (assets) params.accepted_assets = assets;
  let inv: any;
  try { inv = await cryptoApi(env, "createInvoice", params); }
  catch (e) { await failPayment(env, paymentId, "invoice_failed"); throw e; }
  const url = inv?.bot_invoice_url || inv?.mini_app_invoice_url || inv?.web_app_invoice_url;
  if (!inv?.invoice_id || typeof url !== "string") { await failPayment(env, paymentId, "invoice_failed:no_url"); throw new HttpError(502, "invoice_failed"); }
  await env.DB.prepare("UPDATE payments SET provider_session_id=?, invoice_url=? WHERE id=?").bind(String(inv.invoice_id), url, paymentId).run();
  await moveToAwaitingPayment(env, o, `user:${s.tgId}`);
  const payment = (await env.DB.prepare("SELECT * FROM payments WHERE id=?").bind(paymentId).first<PaymentRow>())!;
  return { payment, url };
}

/** Подтверждение крипто-оплаты: invoice должен совпасть со счётом, который мы выставили (payload, id, сумма, фиат). */
async function settleCryptoInvoice(env: Env, inv: any): Promise<string> {
  if (!inv || inv.status !== "paid") return "ignored";
  if (!validPayload(inv.payload)) { await notifyAdmins(env, `⚠️ Оплаченный крипто-счёт без нашего payload: invoice_id=${inv.invoice_id}`); return "unknown"; }
  const p = await findPaymentByPayload(env, PROVIDER_CRYPTO, inv.payload);
  if (!p) { await notifyAdmins(env, `⚠️ Оплаченный крипто-счёт не найден в базе: invoice_id=${inv.invoice_id}`); return "unknown"; }
  const idOk = !p.provider_session_id || p.provider_session_id === String(inv.invoice_id);
  const amountOk = inv.currency_type === "fiat" && inv.fiat === p.currency && Math.abs(Number(inv.amount) - p.amount) < 0.005;
  if (!idOk || !amountOk) {
    await notifyAdmins(env, `⚠️ Крипто-оплата не совпала со счётом (платёж #${p.id}, заказ №${p.order_id}): ожидалось ${p.amount} ${p.currency}, пришло ${inv.amount} ${inv.fiat ?? inv.asset}, invoice_id=${inv.invoice_id}`);
    return "mismatch";
  }
  return await creditPayment(env, p, { providerChargeId: String(inv.invoice_id), paidAsset: inv.paid_asset ?? inv.asset ?? null, paidAmount: inv.paid_amount ?? null });
}

/** Подпись Crypto Pay: HMAC-SHA256(тело) с ключом SHA256(токен), заголовок crypto-pay-api-signature. */
async function cryptoWebhook(req: Request, env: Env): Promise<Response> {
  if (!env.CRYPTO_PAY_TOKEN) throw new HttpError(404, "not_found");
  const raw = await req.text();
  const sig = (req.headers.get("crypto-pay-api-signature") || "").toLowerCase();
  const key = await crypto.subtle.digest("SHA-256", enc.encode(env.CRYPTO_PAY_TOKEN));
  if (!sig || !safeEqual(hex(await hmac(key, raw)), sig)) throw new HttpError(401, "bad_signature");
  let upd: any; try { upd = JSON.parse(raw); } catch { throw new HttpError(400, "bad_json"); }
  if (upd?.update_type !== "invoice_paid") return json({ ok: true, ignored: true });
  const res = await settleCryptoInvoice(env, upd.payload);
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id,provider) VALUES (?,?)").bind(`crypto:${upd.update_id ?? upd.payload?.invoice_id}`, PROVIDER_CRYPTO).run();
  return json({ ok: true, result: res });
}

/** Ручная/клиентская сверка: спрашиваем Crypto Pay о неоплаченных счетах заказа (на случай потерянного вебхука). */
async function syncCryptoPayments(env: Env, orderId: number) {
  if (!cryptoEnabled(env)) return;
  const { results } = await env.DB.prepare("SELECT * FROM payments WHERE order_id=? AND provider=? AND status='pending' AND provider_session_id IS NOT NULL").bind(orderId, PROVIDER_CRYPTO).all<PaymentRow>();
  const fresh = results.filter(p => ageSec(p.created_at) < posInt(env.CRYPTO_INVOICE_TTL_SEC, 3600) + 3600);
  if (!fresh.length) return;
  const res = await cryptoApi(env, "getInvoices", { invoice_ids: fresh.map(p => p.provider_session_id).join(",") });
  const items: any[] = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
  for (const inv of items) await settleCryptoInvoice(env, inv);
}

// ---------- Зачисление (общее для Stars и Crypto) ----------
/**
 * Идемпотентное зачисление. Платёж переводится в paid атомарным UPDATE ... WHERE status IN ('pending','failed'),
 * заказ — атомарным UPDATE ... WHERE status IN ('draft','awaiting_payment'). Повтор вебхука ничего не удваивает.
 * Если деньги пришли, а заказ уже оплачен/закрыт — платёж помечается как дубль: Stars возвращаются автоматически, крипта — вручную.
 */
async function creditPayment(env: Env, p: PaymentRow, info: { chargeId?: string | null; providerChargeId?: string | null; paidAsset?: string | null; paidAmount?: string | null }): Promise<string> {
  const claim = await env.DB.prepare(
    "UPDATE payments SET status='paid', paid_at=datetime('now'), telegram_payment_charge_id=COALESCE(?2,telegram_payment_charge_id), provider_payment_charge_id=COALESCE(?3,provider_payment_charge_id), paid_asset=?4, paid_amount=?5, note=NULL WHERE id=?1 AND status IN ('pending','failed')")
    .bind(p.id, info.chargeId ?? null, info.providerChargeId ?? null, info.paidAsset ?? null, info.paidAmount ?? null).run();
  if (!claim.meta.changes) {
    // Повторная доставка: платёж уже зачтён. Если процесс упал до afterPaid — доделываем.
    const cur = await env.DB.prepare("SELECT status, note FROM payments WHERE id=?").bind(p.id).first<{ status: string; note: string | null }>();
    if (cur?.status === "paid" && !cur.note) await afterPaid(env, p.order_id);
    return "duplicate_delivery";
  }
  const o = await env.DB.prepare("SELECT o.status, u.tg_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?").bind(p.order_id).first<{ status: string; tg_id: number }>();
  const prev = o?.status ?? "awaiting_payment";
  const claimOrder = await env.DB.prepare("UPDATE orders SET status='paid', updated_at=datetime('now') WHERE id=? AND status IN ('draft','awaiting_payment')").bind(p.order_id).run();
  if (claimOrder.meta.changes) {
    await env.DB.prepare("INSERT INTO order_events (order_id, actor, from_status, to_status, note) VALUES (?,?,?,?,?)").bind(p.order_id, "system", prev, "paid", `payment:${p.provider}:${p.id}`).run();
    await afterPaid(env, p.order_id);
    return "credited";
  }
  // Деньги получены, но заказ не может быть оплачен (уже оплачен другим платежом, отклонён и т.п.)
  const note = `not_credited:order_${prev}`;
  await env.DB.prepare("UPDATE payments SET note=? WHERE id=?").bind(note, p.id).run();
  if (p.provider === PROVIDER_STARS) {
    const fresh = (await env.DB.prepare("SELECT * FROM payments WHERE id=?").bind(p.id).first<PaymentRow>())!;
    if (await refundStars(env, fresh)) {
      await env.DB.prepare("UPDATE payments SET status='refunded', note=? WHERE id=?").bind(`${note};auto_refunded`, p.id).run();
      if (o) await notifyUser(env, o.tg_id, `Платёж по заказу №${p.order_id} был лишним — Stars возвращены автоматически.`);
      await notifyAdmins(env, `ℹ️ Лишний платёж Stars по заказу №${p.order_id} автоматически возвращён (платёж #${p.id}).`);
    } else await notifyAdmins(env, `⚠️ Лишний платёж Stars по заказу №${p.order_id} (платёж #${p.id}, charge ${info.chargeId}) — автоматический возврат не удался, верните вручную.`);
  } else {
    await notifyAdmins(env, `⚠️ Лишний крипто-платёж по заказу №${p.order_id} (платёж #${p.id}, ${p.amount} ${p.currency}) — нужен ручной возврат в Crypto Bot.`);
    if (o) await notifyUser(env, o.tg_id, `Мы получили лишний платёж по заказу №${p.order_id}. Поддержка свяжется с вами для возврата.`);
  }
  return "not_credited";
}


// ===== routes/client.ts =====

const OBJECTIVES = ["traffic", "website_visits", "subscribers", "reach", "engagement"];
const str = (v: unknown, max: number, req = true) => {
  if (typeof v !== "string") { if (req) throw new HttpError(400, "bad_input"); return ""; }
  const s = v.trim(); if ((req && !s) || s.length > max) throw new HttpError(400, "bad_input"); return s;
};
const num = (v: unknown) => (typeof v === "number" && isFinite(v) && v > 0 ? v : undefined);
const url = (v: unknown) => { const s = str(v, 500); try { const u = new URL(s); if (!["https:", "http:"].includes(u.protocol)) throw 0; return s; } catch { throw new HttpError(400, "bad_url"); } };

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
    const b: any = await readJson(req); const p = await platform(env, b.platform);
    return json(quote({ daily: num(b.daily_budget), total: num(b.total_budget), days: Number(b.days) }, p.commission_pct, p.min_daily_budget, p.currency));
  }
  if (path === "/api/orders" && m === "POST") {
    const b: any = await readJson(req); const p = await platform(env, b.platform);
    if (!OBJECTIVES.includes(b.objective)) throw new HttpError(400, "bad_objective");
    const q = quote({ daily: num(b.daily_budget), total: num(b.total_budget), days: Number(b.days) }, p.commission_pct, p.min_daily_budget, p.currency);
    const geo = { country: str(b.geo?.country, 80), region: str(b.geo?.region, 80, false), city: str(b.geo?.city, 80, false), radius_km: num(b.geo?.radius_km) ?? null };
    const age_min = Number(b.audience?.age_min ?? 18), age_max = Number(b.audience?.age_max ?? 65);
    if (!(age_min >= 18 && age_max <= 65 && age_min <= age_max)) throw new HttpError(400, "bad_age_range");
    const audience = { age_min, age_max, language: str(b.audience?.language, 10, false), interests: (Array.isArray(b.audience?.interests) ? b.audience.interests : []).slice(0, 20).map((x: unknown) => str(x, 60)) };
    const creative = { headline: str(b.creative?.headline, 80), text: str(b.creative?.text, 500), link: url(b.creative?.link), image_url: b.creative?.image_url ? url(b.creative.image_url) : null, video_url: b.creative?.video_url ? url(b.creative.video_url) : null };
    const r = await env.DB.prepare("INSERT INTO orders (user_id,platform,status,objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency) VALUES (?,?, 'draft',?,?,?,?,?,?,?,?,?,?,?)")
      .bind(s.userId, p.code, b.objective, JSON.stringify(geo), JSON.stringify(audience), JSON.stringify(creative), q.daily, q.adBudget, q.days, q.adBudget, q.commission, q.total, q.currency).run();
    return json({ id: r.meta.last_row_id, quote: q }, 201);
  }
  if (path === "/api/orders" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT id,platform,status,objective,ad_budget,commission,total_price,currency,days,created_at FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 100").bind(s.userId).all();
    return json({ orders: results });
  }
  const mo = path.match(/^\/api\/orders\/(\d+)(\/(pay-options|pay|stats|repeat|sync))?$/);
  if (mo) {
    const id = Number(mo[1]);
    const o = await env.DB.prepare("SELECT * FROM orders WHERE id=? AND user_id=?").bind(id, s.userId).first<any>(); // проверка владельца заказа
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
    if (mo[3] === "pay-options" && m === "GET") {
      const methods: any[] = []; const rate = starsRate(env);
      if (rate) methods.push({ code: "stars", stars: starsFor(o.total_price, rate) });
      if (cryptoEnabled(env)) methods.push({ code: "crypto" });
      return json({ status: o.status, total: o.total_price, currency: o.currency, methods });
    }
    if (mo[3] === "pay" && m === "POST") {
      if (!["draft", "awaiting_payment"].includes(o.status)) throw new HttpError(409, "bad_status");
      const b = await readJson(req, true);
      const method = b.method === undefined ? "stars" : b.method;
      if (method === "stars") {
        const r = await createStarsPayment(env, o, s);
        return json({ method, payment_id: r.payment.id, invoice_url: r.url, payment_url: r.url, stars: r.stars });
      }
      if (method === "crypto") {
        const r = await createCryptoPayment(env, o, s);
        return json({ method, payment_id: r.payment.id, invoice_url: r.url, payment_url: r.url });
      }
      throw new HttpError(400, "bad_method");
    }
    if (mo[3] === "sync" && m === "POST") {
      // Статус меняется только серверными подтверждениями (successful_payment / вебхук Crypto Pay / getInvoices).
      if (["draft", "awaiting_payment"].includes(o.status)) {
        try { await syncCryptoPayments(env, id); } catch (e) { console.error("sync error", e); }
      }
      const cur = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first<{ status: string }>();
      return json({ status: cur?.status ?? o.status });
    }
    if (mo[3] === "repeat" && m === "POST") {
      const r = await env.DB.prepare("INSERT INTO orders (user_id,platform,status,objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency) SELECT user_id,platform,'draft',objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency FROM orders WHERE id=?").bind(id).run();
      return json({ id: r.meta.last_row_id }, 201);
    }
  }
  if (path === "/api/tickets" && m === "POST") {
    const b: any = await readJson(req);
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
      const pay = await env.DB.prepare("SELECT id,provider,amount,currency,status,telegram_payment_charge_id,provider_payment_charge_id,paid_asset,paid_amount,note,created_at,paid_at FROM payments WHERE order_id=? ORDER BY id").bind(id).all();
      return json({ order: o, events: ev.results, payments: pay.results });
    }
    if (mo[2] && m === "POST") {
      requireAdmin(s, ["owner", "manager"]);
      const b: any = await readJson(req);
      if (typeof b.status !== "string") throw new HttpError(400, "bad_input");
      // Оплаченным заказ становится только по серверному подтверждению платежа, не вручную.
      if (SYSTEM_ONLY_STATUSES.includes(b.status)) throw new HttpError(409, "status_system_only");
      const cur = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first<{ status: string }>();
      if (!cur) throw new HttpError(404, "not_found");
      if (!(TRANSITIONS[cur.status] || []).includes(b.status)) throw new HttpError(409, `bad_transition ${cur.status}->${b.status}`);
      let manualRefund = false;
      if (b.status === "refunded") {
        const { results: paid } = await env.DB.prepare("SELECT * FROM payments WHERE order_id=? AND status='paid' AND note IS NULL").bind(id).all<PaymentRow>();
        for (const p of paid) {
          if (p.provider === PROVIDER_STARS) {
            if (!(await refundStars(env, p))) throw new HttpError(502, "refund_failed");
            await env.DB.prepare("UPDATE payments SET status='refunded' WHERE id=?").bind(p.id).run();
          } else manualRefund = true; // крипту возвращает администратор вручную в Crypto Bot
        }
      }
      if (b.external_campaign_id) await env.DB.prepare("UPDATE orders SET external_campaign_id=? WHERE id=?").bind(String(b.external_campaign_id).slice(0, 100), id).run();
      try { await setStatus(env, id, b.status, `admin:${s.tgId}`, typeof b.note === "string" ? b.note.slice(0, 500) : manualRefund ? "crypto_manual_refund_required" : undefined); }
      catch (e) { throw new HttpError(409, String((e as Error).message)); }
      const o = await env.DB.prepare("SELECT u.tg_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?").bind(id).first<{ tg_id: number }>();
      if (o) await notifyUser(env, o.tg_id, `Статус заказа №${id}: ${b.status}`);
      return json({ ok: true, manual_refund_required: manualRefund });
    }
  }
  if (path === "/api/admin/stats" && m === "GET") {
    const r = await env.DB.prepare("SELECT COUNT(*) orders, COALESCE(SUM(CASE WHEN status NOT IN ('draft','awaiting_payment','failed','refunded') THEN total_price END),0) turnover, COALESCE(SUM(CASE WHEN status NOT IN ('draft','awaiting_payment','failed','refunded') THEN commission END),0) commission FROM orders").first();
    return json(r);
  }
  if (path === "/api/admin/platforms" && m === "GET") return json({ platforms: (await env.DB.prepare("SELECT * FROM platforms").all()).results });
  if (path === "/api/admin/platforms" && m === "POST") {
    requireAdmin(s, ["owner"]); const b: any = await readJson(req);
    const cp = Number(b.commission_pct), md = Number(b.min_daily_budget);
    if (typeof b.code !== "string" || !isFinite(cp) || cp < 0 || cp > 100 || !isFinite(md) || md <= 0) throw new HttpError(400, "bad_input");
    await env.DB.prepare("UPDATE platforms SET enabled=?, commission_pct=?, min_daily_budget=? WHERE code=?")
      .bind(b.enabled ? 1 : 0, cp, md, b.code).run();
    return json({ ok: true }); // auto_launch включается только вручную после подключения адаптера
  }
  if (path === "/api/admin/admins" && m === "POST") {
    requireAdmin(s, ["owner"]); const b: any = await readJson(req);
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
      // /api/payments/webhook — прежнее имя маршрута, оставлено как алиас
      if ((path === "/api/payments/crypto-webhook" || path === "/api/payments/webhook") && req.method === "POST") return await cryptoWebhook(req, env);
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

const HELP_TEXT = "V-ONE TARGET: реклама в Instagram, Facebook, Google и Telegram.\n\n/start — открыть конструктор рекламы\n/paysupport — помощь по платежам (опишите проблему после команды: /paysupport <текст>)\n/help — эта справка\n\nОплата принимается в Telegram Stars и в криптовалюте.";

async function paySupport(env: Env, msg: any) {
  const chatId = msg.chat.id; const from = msg.from;
  if (!from?.id) return;
  const userId = await upsertUser(env, from);
  const { results } = await env.DB.prepare("SELECT p.order_id,p.provider,p.amount,p.currency,p.status,p.telegram_payment_charge_id FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.user_id=? ORDER BY p.id DESC LIMIT 3").bind(userId).all<any>();
  const list = results.map(p => `• заказ №${p.order_id}: ${p.amount} ${p.currency}, ${p.provider === PROVIDER_STARS ? "Stars" : "крипто"}, ${p.status}${p.telegram_payment_charge_id ? `, charge ${p.telegram_payment_charge_id}` : ""}`).join("\n");
  const rest = String(msg.text || "").trim().replace(/^\S+\s*/, "").slice(0, 1800);
  if (!rest) {
    await tg(env, "sendMessage", { chat_id: chatId, text: `Поддержка по платежам. Опишите проблему одним сообщением: /paysupport <текст> (укажите номер заказа).${list ? `\n\nВаши последние платежи:\n${list}` : ""}` });
    return;
  }
  const t = await env.DB.prepare("INSERT INTO tickets (user_id,subject) VALUES (?,?)").bind(userId, "Платёж (из бота)").run();
  await env.DB.prepare("INSERT INTO ticket_messages (ticket_id,author,body) VALUES (?, 'user', ?)").bind(t.meta.last_row_id, `${rest}${list ? `\n\nПоследние платежи:\n${list}` : ""}`.slice(0, 2000)).run();
  await tg(env, "sendMessage", { chat_id: chatId, text: `Обращение №${t.meta.last_row_id} по платежу принято. Мы ответим в Telegram.` });
  await notifyAdmins(env, `Новое обращение по платежу №${t.meta.last_row_id} от ${from.username ? "@" + from.username : from.id}: ${rest.slice(0, 300)}`);
}

async function botWebhook(req: Request, env: Env): Promise<Response> {
  // Секрет обязателен: без WEBHOOK_SECRET вебхук закрыт целиком.
  const got = req.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!env.WEBHOOK_SECRET || !safeEqual(got, env.WEBHOOK_SECRET)) throw new HttpError(401, "bad_secret");
  const u: any = await req.json().catch(() => null);
  if (!u || typeof u !== "object") throw new HttpError(400, "bad_json");
  // Платёжные апдейты: ошибки не глотаем (500 -> Telegram повторит доставку; обработка идемпотентна).
  if (u.pre_checkout_query) { await handlePreCheckout(env, u.pre_checkout_query); return json({ ok: true }); }
  const msg = u.message;
  if (msg?.successful_payment) { await handleSuccessfulPayment(env, msg); return json({ ok: true }); }
  try {
    if (typeof msg?.text === "string") {
      const cmd = msg.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase();
      if (cmd === "/start") {
        await tg(env, "sendMessage", { chat_id: msg.chat.id, text: "V-ONE TARGET: запустите рекламу в Instagram, Facebook, Google и Telegram за несколько шагов.",
          reply_markup: { inline_keyboard: [[{ text: "Создать рекламу", web_app: { url: new URL(req.url).origin } }]] } });
      } else if (cmd === "/paysupport") await paySupport(env, msg);
      else if (cmd === "/help") await tg(env, "sendMessage", { chat_id: msg.chat.id, text: HELP_TEXT });
      else await notifyUser(env, msg.chat.id, "Нажмите /start, чтобы открыть конструктор рекламы.");
    } else if (msg?.chat?.id) await notifyUser(env, msg.chat.id, "Нажмите /start, чтобы открыть конструктор рекламы.");
  } catch (e) { console.error("bot command error", e); }
  return json({ ok: true });
}


