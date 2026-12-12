import { Env, HttpError, TgUser } from "../types";
const enc = new TextEncoder();
async function hmac(key: BufferSource, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}
/** Проверка подлинности Telegram Mini App initData (HMAC по схеме WebAppData). */
export async function verifyInitData(initData: string, botToken: string, maxAgeSec = 86400): Promise<TgUser> {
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
export interface Session { userId: number; tgId: number; adminRole: string | null }
export async function authenticate(req: Request, env: Env): Promise<Session> {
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
export function requireAdmin(s: Session, roles: string[] = ["owner", "manager", "support"]) {
  if (!s.adminRole || !roles.includes(s.adminRole)) throw new HttpError(403, "forbidden");
}
