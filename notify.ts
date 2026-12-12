import { Env } from "../types";
export async function tg(env: Env, method: string, body: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json() as Promise<{ ok: boolean }>;
}
export async function notifyUser(env: Env, tgId: number, text: string) { try { await tg(env, "sendMessage", { chat_id: tgId, text }); } catch {} }
export async function notifyAdmins(env: Env, text: string) {
  const { results } = await env.DB.prepare("SELECT tg_id FROM admins").all<{ tg_id: number }>();
  await Promise.all(results.map(a => notifyUser(env, a.tg_id, text)));
}
