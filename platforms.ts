import { Env } from "../types";
export interface LaunchResult { ok: boolean; externalId?: string; reason?: string }
/**
 * Запуск кампании через официальный API площадки.
 * Пока адаптер не подключён и не включён (platforms.auto_launch=1) — возвращаем ok:false,
 * и заказ уходит на ручную проверку. Успешный запуск НЕ имитируется.
 */
export async function launchCampaign(_env: Env, platform: string, _order: Record<string, unknown>): Promise<LaunchResult> {
  switch (platform) {
    case "telegram": return { ok: false, reason: "no_public_api_manual_only" };
    case "instagram":
    case "facebook": return { ok: false, reason: "meta_adapter_not_configured" };
    case "google": return { ok: false, reason: "google_adapter_not_configured" };
    default: return { ok: false, reason: "unknown_platform" };
  }
}
