# V-ONE TARGET
Telegram-бот + Mini App + админка на Cloudflare Workers + D1. Отдельно от V1 ADS.

## Состояние
Готово: схема D1 (применена к `v-one-target-db`), API клиента и админа, проверка initData, лимиты, шаги заказа,
статусная машина, идемпотентный webhook оплаты, уведомления, Mini App и админ-панель.
Не подключено (намеренно, без имитации): платёжный провайдер (`src/payments/provider.ts`) и адаптеры площадок
(`src/adapters/platforms.ts`) — заказы идут на ручную проверку. Площадки по умолчанию выключены (включает админ).

## Запуск
```
npm i
wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
wrangler secret put ADMIN_BOOTSTRAP_TG_ID   # ваш Telegram ID — станете owner
wrangler deploy
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" -d url=https://<worker>.workers.dev/tg/hook -d secret_token=<WEBHOOK_SECRET>
```
В @BotFather: Menu Button → URL Worker. Админка: `/admin.html` (открывать из Telegram).
Дополнительно включите Cloudflare Rate Limiting rule на `/api/*`.
