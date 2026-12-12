import { Env } from "../types";
import { notifyAdmins, notifyUser } from "./notify";
import { launchCampaign } from "../adapters/platforms";

export const TRANSITIONS: Record<string, string[]> = {
  draft: ["awaiting_payment"], awaiting_payment: ["paid", "failed"], paid: ["in_review", "launching"],
  in_review: ["approved", "rejected"], approved: ["launching", "active", "rejected"], launching: ["active", "failed", "in_review"],
  active: ["paused", "completed"], paused: ["active", "completed"], failed: ["in_review", "refunded"], rejected: ["refunded"],
};
export async function setStatus(env: Env, orderId: number, to: string, actor: string, note?: string) {
  const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first<{ status: string }>();
  if (!o) throw new Error("order_not_found");
  if (!(TRANSITIONS[o.status] || []).includes(to)) throw new Error(`bad_transition ${o.status}->${to}`);
  await env.DB.batch([
    env.DB.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").bind(to, orderId),
    env.DB.prepare("INSERT INTO order_events (order_id, actor, from_status, to_status, note) VALUES (?,?,?,?,?)").bind(orderId, actor, o.status, to, note ?? null),
  ]);
}
/** После подтверждённой оплаты: попытка автозапуска, иначе — ручная проверка. */
export async function afterPaid(env: Env, orderId: number) {
  await setStatus(env, orderId, "paid", "system");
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
