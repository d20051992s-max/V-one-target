// V-ONE TARGET — единый файл Worker (без папок, чтобы загружать с телефона)
// Оплата: Telegram Stars (XTR) + криптовалюта через Crypto Pay (@CryptoBot).

// ===== types.ts =====
interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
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

interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
  language_code?: string;
}

class HttpError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/** Безопасный разбор JSON-тела: ошибка формата -> 400, а не 500. */
async function readJson(req: Request, optional = false): Promise<any> {
  const t = await req.text();
  if (!t.trim()) {
    if (optional) return {};
    throw new HttpError(400, "bad_json");
  }
  try {
    const v = JSON.parse(t);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw 0;
    return v;
  } catch {
    throw new HttpError(400, "bad_json");
  }
}

// ===== frontend/pages.ts =====
// Полноценный современный интерфейс Telegram Mini App (V-ONE TARGET)
const INDEX_HTML = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>V-ONE TARGET</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <script src="https://cdn.tailwindcss.com"></script>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: var(--tg-theme-bg-color, #0f1115);
      --sec-bg: var(--tg-theme-secondary-bg-color, #181b22);
      --text: var(--tg-theme-text-color, #ffffff);
      --hint: var(--tg-theme-hint-color, #8e95a5);
      --btn: var(--tg-theme-button-color, #3b82f6);
      --btn-text: var(--tg-theme-button-text-color, #ffffff);
      --border: rgba(142, 149, 165, 0.16);
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      margin: 0;
      padding: 0 0 88px 0;
      overflow-x: hidden;
    }
    .card {
      background-color: var(--sec-bg);
      border: 1px solid var(--border);
      border-radius: 18px;
    }
    .input-field {
      width: 100%;
      background-color: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 12px 14px;
      font-size: 15px;
      outline: none;
      transition: border-color 0.2s, box-shadow 0.2s;
    }
    .input-field:focus {
      border-color: var(--btn);
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.15);
    }
    .btn-primary {
      background-color: var(--btn);
      color: var(--btn-text);
      font-weight: 600;
      border-radius: 14px;
      padding: 14px 18px;
      width: 100%;
      transition: transform 0.1s, opacity 0.2s;
    }
    .btn-primary:active { transform: scale(0.98); opacity: 0.9; }
    .btn-primary:disabled { opacity: 0.5; pointer-events: none; }
    .nav-bar {
      position: fixed;
      bottom: 0; left: 0; right: 0;
      background-color: var(--sec-bg);
      border-top: 1px solid var(--border);
      backdrop-filter: blur(12px);
      z-index: 40;
      padding-bottom: env(safe-area-inset-bottom, 8px);
    }
    .tab-btn { color: var(--hint); transition: color 0.2s; }
    .tab-btn.active { color: var(--btn); }
    .platform-pill {
      border: 1.5px solid var(--border);
      background-color: var(--bg);
      border-radius: 14px;
      padding: 12px;
      transition: all 0.2s;
    }
    .platform-pill.selected {
      border-color: var(--btn);
      background: linear-gradient(135deg, rgba(59,130,246,0.14), rgba(59,130,246,0.04));
    }
    .badge {
      font-size: 11px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    /* Custom scrollbar hide */
    ::-webkit-scrollbar { display: none; }
  </style>
</head>
<body>
  <!-- Уведомление (Toast) вместо alert() -->
  <div id="toast" class="fixed top-4 left-4 right-4 z-50 hidden transform transition-all duration-300">
    <div id="toast-box" class="px-4 py-3 rounded-2xl shadow-lg text-sm font-medium flex items-center justify-between bg-zinc-900 text-white border border-white/10">
      <span id="toast-msg"></span>
    </div>
  </div>

  <!-- Верхняя шапка -->
  <header class="px-4 pt-4 pb-2 flex items-center justify-between">
    <div class="flex items-center gap-2.5">
      <div class="w-9 h-9 rounded-xl flex items-center justify-center font-extrabold text-white shadow-md" style="background: linear-gradient(135deg, #3b82f6, #8b5cf6);">V1</div>
      <div>
        <h1 class="text-base font-bold leading-tight tracking-tight">V-ONE TARGET</h1>
        <p class="text-xs" style="color: var(--hint);">Рекламный кабинет</p>
      </div>
    </div>
    <div id="user-badge" class="text-xs px-3 py-1.5 rounded-full card font-medium" style="color: var(--hint);">
      Загрузка...
    </div>
  </header>

  <!-- Контейнер вкладок -->
  <main class="px-4 pt-2 space-y-4">

    <!-- ВКЛАДКА 1: КОНСТРУКТОР ЗАКАЗА -->
    <section id="view-create" class="space-y-4">
      <!-- Шаг 1: Площадка -->
      <div class="card p-4 space-y-3">
        <div class="flex items-center justify-between">
          <span class="text-xs font-bold uppercase tracking-wider" style="color: var(--hint);">1. Площадка</span>
          <span id="platform-comm" class="text-xs font-medium text-blue-400"></span>
        </div>
        <div id="platforms-grid" class="grid grid-cols-2 gap-2.5">
          <div class="col-span-2 text-center py-4 text-sm" style="color: var(--hint);">Загрузка площадок...</div>
        </div>
      </div>

      <!-- Шаг 2: Цель кампании -->
      <div class="card p-4 space-y-3">
        <span class="text-xs font-bold uppercase tracking-wider block" style="color: var(--hint);">2. Цель рекламы</span>
        <select id="f-objective" class="input-field">
          <option value="traffic">Трафик / Переходы</option>
          <option value="website_visits">Посещения сайта</option>
          <option value="subscribers">Подписчики в канал / профиль</option>
          <option value="reach">Максимальный охват</option>
          <option value="engagement">Вовлеченность (лайки, реакции)</option>
        </select>
      </div>

      <!-- Шаг 3: Гео и Аудитория -->
      <div class="card p-4 space-y-3">
        <span class="text-xs font-bold uppercase tracking-wider block" style="color: var(--hint);">3. Гео и аудитория</span>
        <div class="grid grid-cols-2 gap-2.5">
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Страна *</label>
            <input id="f-country" type="text" placeholder="Украина, Польша..." class="input-field" value="Украина" />
          </div>
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Город (необяз.)</label>
            <input id="f-city" type="text" placeholder="Одесса, Киев..." class="input-field" />
          </div>
        </div>
        <div class="grid grid-cols-3 gap-2.5">
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Возраст от</label>
            <input id="f-age-min" type="number" min="18" max="65" value="21" class="input-field" />
          </div>
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Возраст до</label>
            <input id="f-age-max" type="number" min="18" max="65" value="45" class="input-field" />
          </div>
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Язык</label>
            <input id="f-lang" type="text" placeholder="ru, uk, en" value="ru" class="input-field" />
          </div>
        </div>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Интересы (через запятую)</label>
          <input id="f-interests" type="text" placeholder="Бизнес, криптовалюта, авто..." class="input-field" />
        </div>
      </div>

      <!-- Шаг 4: Креатив -->
      <div class="card p-4 space-y-3">
        <span class="text-xs font-bold uppercase tracking-wider block" style="color: var(--hint);">4. Объявление</span>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Заголовок (до 80 символов) *</label>
          <input id="f-headline" type="text" maxlength="80" placeholder="Запустите рекламу за 2 минуты" class="input-field" />
        </div>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Текст объявления (до 500 символов) *</label>
          <textarea id="f-text" rows="3" maxlength="500" placeholder="Опишите ваше предложение и призыв к действию..." class="input-field"></textarea>
        </div>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Посадочная ссылка (только HTTPS) *</label>
          <input id="f-link" type="url" placeholder="https://t.me/your_channel" class="input-field" />
        </div>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Ссылка на картинку/баннер (HTTPS, необяз.)</label>
          <input id="f-image" type="url" placeholder="https://..." class="input-field" />
        </div>
      </div>

      <!-- Шаг 5: Бюджет и Калькулятор -->
      <div class="card p-4 space-y-3">
        <span class="text-xs font-bold uppercase tracking-wider block" style="color: var(--hint);">5. Бюджет и срок</span>
        <div class="grid grid-cols-2 gap-2.5">
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Бюджет в день (<span class="curr-label">USD</span>)</label>
            <input id="f-daily" type="number" min="1" step="1" value="20" class="input-field" oninput="recalcQuote()" />
          </div>
          <div>
            <label class="text-xs mb-1 block" style="color: var(--hint);">Дней (1–90)</label>
            <input id="f-days" type="number" min="1" max="90" value="5" class="input-field" oninput="recalcQuote()" />
          </div>
        </div>

        <!-- Итоговый чек -->
        <div class="p-3.5 rounded-2xl space-y-1.5 text-sm" style="background-color: var(--bg); border: 1px dashed var(--border);">
          <div class="flex justify-between">
            <span style="color: var(--hint);">Рекламный бюджет:</span>
            <span id="q-ad" class="font-semibold">100.00 USD</span>
          </div>
          <div class="flex justify-between">
            <span style="color: var(--hint);">Комиссия сервиса:</span>
            <span id="q-comm" class="font-semibold">15.00 USD</span>
          </div>
          <div class="pt-1.5 mt-1 border-t flex justify-between text-base font-bold" style="border-color: var(--border);">
            <span>Итого к оплате:</span>
            <span id="q-total" class="text-blue-400">115.00 USD</span>
          </div>
          <p id="q-error" class="text-xs text-red-400 hidden pt-1"></p>
        </div>

        <button id="btn-submit-order" onclick="submitOrder()" class="btn-primary shadow-lg">
          Перейти к оплате
        </button>
      </div>
    </section>

    <!-- ВКЛАДКА 2: МОИ ЗАКАЗЫ -->
    <section id="view-orders" class="hidden space-y-3">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold">Мои кампании</h2>
        <button onclick="loadOrders()" class="text-xs font-semibold text-blue-400 px-3 py-1.5 rounded-xl card">Обновить</button>
      </div>
      <div id="orders-list" class="space-y-3">
        <div class="card p-6 text-center text-sm" style="color: var(--hint);">Загрузка заказов...</div>
      </div>
    </section>

    <!-- ВКЛАДКА 3: ПОДДЕРЖКА -->
    <section id="view-support" class="hidden space-y-4">
      <div class="card p-4 space-y-3">
        <h2 class="text-lg font-bold">Поддержка и помощь</h2>
        <p class="text-xs leading-relaxed" style="color: var(--hint);">
          Есть вопрос по модерации, запуску рекламы или оплате? Создайте обращение, и менеджер ответит вам прямо в Telegram.
        </p>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Тема обращения</label>
          <input id="t-subject" type="text" maxlength="120" placeholder="Например: Вопрос по заказу №12" class="input-field" />
        </div>
        <div>
          <label class="text-xs mb-1 block" style="color: var(--hint);">Сообщение</label>
          <textarea id="t-body" rows="4" maxlength="2000" placeholder="Опишите ваш вопрос подробно..." class="input-field"></textarea>
        </div>
        <button onclick="sendTicket()" class="btn-primary">Отправить обращение</button>
      </div>
    </section>

    <!-- ВКЛАДКА 4: АДМИН-ПАНЕЛЬ (показывается только админам) -->
    <section id="view-admin" class="hidden space-y-4">
      <div class="grid grid-cols-3 gap-2">
        <div class="card p-3 text-center">
          <div class="text-[11px]" style="color: var(--hint);">Заказов</div>
          <div id="adm-cnt" class="text-base font-extrabold mt-0.5">—</div>
        </div>
        <div class="card p-3 text-center">
          <div class="text-[11px]" style="color: var(--hint);">Оборот</div>
          <div id="adm-turn" class="text-base font-extrabold mt-0.5 text-emerald-400">—</div>
        </div>
        <div class="card p-3 text-center">
          <div class="text-[11px]" style="color: var(--hint);">Комиссия</div>
          <div id="adm-comm" class="text-base font-extrabold mt-0.5 text-blue-400">—</div>
        </div>
      </div>
      <div class="flex items-center justify-between">
        <h3 class="text-base font-bold">Все заказы клиентов</h3>
        <button onclick="loadAdminData()" class="text-xs font-semibold text-blue-400 px-3 py-1.5 rounded-xl card">Обновить</button>
      </div>
      <div id="admin-orders-list" class="space-y-3"></div>
    </section>

  </main>

  <!-- МОДАЛЬНОЕ ОКНО ОПЛАТЫ И ДЕТАЛЕЙ ЗАКАЗА -->
  <div id="modal-overlay" class="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 hidden flex items-end sm:items-center justify-center p-3">
    <div class="card w-full max-w-md p-5 space-y-4 max-h-[88vh] overflow-y-auto shadow-2xl">
      <div class="flex items-center justify-between border-b pb-3" style="border-color: var(--border);">
        <h3 id="modal-title" class="text-base font-bold">Заказ</h3>
        <button onclick="closeModal()" class="w-8 h-8 rounded-full flex items-center justify-center text-lg font-bold" style="background-color: var(--bg);">✕</button>
      </div>
      <div id="modal-body" class="space-y-3 text-sm"></div>
    </div>
  </div>

  <!-- НИЖНЯЯ НАВИГАЦИЯ -->
  <nav class="nav-bar px-2 pt-2">
    <div class="flex justify-around items-center max-w-md mx-auto">
      <button onclick="switchTab('create')" id="tab-create" class="tab-btn active flex flex-col items-center gap-1 py-1 px-3">
        <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"/></svg>
        <span class="text-[11px] font-semibold">Создать</span>
      </button>
      <button onclick="switchTab('orders')" id="tab-orders" class="tab-btn flex flex-col items-center gap-1 py-1 px-3">
        <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
        <span class="text-[11px] font-semibold">Заказы</span>
      </button>
      <button onclick="switchTab('support')" id="tab-support" class="tab-btn flex flex-col items-center gap-1 py-1 px-3">
        <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z"/></svg>
        <span class="text-[11px] font-semibold">Помощь</span>
      </button>
      <button onclick="switchTab('admin')" id="tab-admin" class="tab-btn hidden flex flex-col items-center gap-1 py-1 px-3">
        <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4"/></svg>
        <span class="text-[11px] font-semibold">Админ</span>
      </button>
    </div>
  </nav>

  <script>
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
    }

    let platforms = [];
    let selectedPlatform = null;
    let isAdmin = false;

    const STATUS_LABELS = {
      draft: { text: "Черновик", cls: "bg-zinc-500/20 text-zinc-300" },
      awaiting_payment: { text: "Ждёт оплату", cls: "bg-amber-500/20 text-amber-300" },
      paid: { text: "Оплачен", cls: "bg-blue-500/20 text-blue-300" },
      in_review: { text: "На проверке", cls: "bg-purple-500/20 text-purple-300" },
      approved: { text: "Одобрен", cls: "bg-indigo-500/20 text-indigo-300" },
      launching: { text: "Запускается", cls: "bg-cyan-500/20 text-cyan-300" },
      active: { text: "Активен", cls: "bg-emerald-500/20 text-emerald-300" },
      paused: { text: "На паузе", cls: "bg-orange-500/20 text-orange-300" },
      completed: { text: "Завершён", cls: "bg-zinc-500/20 text-zinc-400" },
      failed: { text: "Ошибка", cls: "bg-red-500/20 text-red-300" },
      rejected: { text: "Отклонён", cls: "bg-red-500/20 text-red-300" },
      refunded: { text: "Возврат", cls: "bg-pink-500/20 text-pink-300" }
    };

    const PLATFORM_ICONS = {
      instagram: "📸 Instagram",
      facebook: "📘 Facebook",
      google: "🔍 Google Ads",
      telegram: "✈️ Telegram Ads"
    };

    function haptic(type = "light") {
      try { tg?.HapticFeedback?.impactOccurred(type); } catch {}
    }

    function showToast(msg, isError = false) {
      const el = document.getElementById("toast");
      const box = document.getElementById("toast-box");
      document.getElementById("toast-msg").textContent = msg;
      box.style.borderColor = isError ? "#ef4444" : "#3b82f6";
      el.classList.remove("hidden");
      setTimeout(() => el.classList.add("hidden"), 3200);
    }

    async function api(path, method = "GET", body = null) {
      const headers = {
        "Authorization": "tma " + (tg?.initData || "")
      };
      if (body) headers["Content-Type"] = "application/json";
      const res = await fetch(path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : null
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Ошибка сервера");
      return data;
    }

    function switchTab(tab) {
      haptic("light");
      ["create", "orders", "support", "admin"].forEach(t => {
        document.getElementById("view-" + t).classList.toggle("hidden", t !== tab);
        document.getElementById("tab-" + t)?.classList.toggle("active", t === tab);
      });
      if (tab === "orders") loadOrders();
      if (tab === "admin") loadAdminData();
    }

    async function initApp() {
      const u = tg?.initDataUnsafe?.user;
      document.getElementById("user-badge").textContent = u ? (u.username ? "@" + u.username : u.first_name) : "Гость";

      try {
        const res = await api("/api/platforms");
        platforms = res.platforms || [];
        renderPlatforms();
      } catch (e) {
        document.getElementById("platforms-grid").innerHTML =
          '<div class="col-span-2 text-center py-3 text-xs text-red-400">Откройте приложение внутри Telegram</div>';
      }

      // Проверяем права администратора
      try {
        await api("/api/admin/stats");
        isAdmin = true;
        document.getElementById("tab-admin").classList.remove("hidden");
      } catch {}
    }

    function renderPlatforms() {
      const grid = document.getElementById("platforms-grid");
      if (!platforms.length) {
        grid.innerHTML = '<div class="col-span-2 text-center py-3 text-xs" style="color:var(--hint)">Нет доступных площадок</div>';
        return;
      }
      if (!selectedPlatform) selectedPlatform = platforms[0];
      grid.innerHTML = platforms.map(p => {
        const active = selectedPlatform && selectedPlatform.code === p.code;
        return \`
          <button type="button" onclick="selectPlatform('\${p.code}')" class="platform-pill text-left \${active ? 'selected' : ''}">
            <div class="font-bold text-sm">\${PLATFORM_ICONS[p.code] || p.title}</div>
            <div class="text-[11px] mt-1" style="color:var(--hint)">от \${p.min_daily_budget} \${p.currency}/день</div>
          </button>
        \`;
      }).join("");
      updatePlatformMeta();
    }

    function selectPlatform(code) {
      haptic("light");
      selectedPlatform = platforms.find(p => p.code === code) || platforms[0];
      renderPlatforms();
    }

    function updatePlatformMeta() {
      if (!selectedPlatform) return;
      document.getElementById("platform-comm").textContent = \`Комиссия \${selectedPlatform.commission_pct}%\`;
      document.querySelectorAll(".curr-label").forEach(el => el.textContent = selectedPlatform.currency);
      const dailyInput = document.getElementById("f-daily");
      if (Number(dailyInput.value) < selectedPlatform.min_daily_budget) {
        dailyInput.value = selectedPlatform.min_daily_budget;
      }
      recalcQuote();
    }

    function recalcQuote() {
      if (!selectedPlatform) return;
      const daily = Number(document.getElementById("f-daily").value || 0);
      const days = Math.floor(Number(document.getElementById("f-days").value || 0));
      const errEl = document.getElementById("q-error");
      const btn = document.getElementById("btn-submit-order");

      if (days < 1 || days > 90) {
        errEl.textContent = "Срок кампании должен быть от 1 до 90 дней";
        errEl.classList.remove("hidden");
        btn.disabled = true;
        return;
      }
      if (daily < selectedPlatform.min_daily_budget) {
        errEl.textContent = \`Минимальный бюджет для \${selectedPlatform.title}: \${selectedPlatform.min_daily_budget} \${selectedPlatform.currency}/день\`;
        errEl.classList.remove("hidden");
        btn.disabled = true;
        return;
      }
      const ad = daily * days;
      if (ad > 100000) {
        errEl.textContent = "Максимальный бюджет кампании — 100 000";
        errEl.classList.remove("hidden");
        btn.disabled = true;
        return;
      }

      errEl.classList.add("hidden");
      btn.disabled = false;

      const comm = Math.round(ad * selectedPlatform.commission_pct) / 100;
      const total = Math.round((ad + comm) * 100) / 100;
      const cur = selectedPlatform.currency;

      document.getElementById("q-ad").textContent = \`\${ad.toFixed(2)} \${cur}\`;
      document.getElementById("q-comm").textContent = \`\${comm.toFixed(2)} \${cur}\`;
      document.getElementById("q-total").textContent = \`\${total.toFixed(2)} \${cur}\`;
    }

    async function submitOrder() {
      if (!selectedPlatform) return;
      const country = document.getElementById("f-country").value.trim();
      const headline = document.getElementById("f-headline").value.trim();
      const text = document.getElementById("f-text").value.trim();
      const link = document.getElementById("f-link").value.trim();
      const image_url = document.getElementById("f-image").value.trim();

      if (!country || !headline || !text || !link) {
        showToast("Заполните все обязательные поля (*)", true);
        return;
      }
      if (!link.startsWith("https://")) {
        showToast("Ссылка должна начинаться с https://", true);
        return;
      }

      const btn = document.getElementById("btn-submit-order");
      btn.disabled = true;
      btn.textContent = "Создаём заказ...";

      try {
        const interestsRaw = document.getElementById("f-interests").value;
        const interests = interestsRaw ? interestsRaw.split(",").map(s => s.trim()).filter(Boolean) : [];

        const payload = {
          platform: selectedPlatform.code,
          objective: document.getElementById("f-objective").value,
          daily_budget: Number(document.getElementById("f-daily").value),
          days: Number(document.getElementById("f-days").value),
          geo: {
            country,
            city: document.getElementById("f-city").value.trim()
          },
          audience: {
            age_min: Number(document.getElementById("f-age-min").value || 18),
            age_max: Number(document.getElementById("f-age-max").value || 65),
            language: document.getElementById("f-lang").value.trim() || "ru",
            interests
          },
          creative: {
            headline,
            text,
            link,
            image_url: image_url || null
          }
        };

        const res = await api("/api/orders", "POST", payload);
        haptic("medium");
        showToast(\`Заказ №\${res.id} создан!\`);
        openPaymentModal(res.id);
      } catch (e) {
        showToast("Ошибка: " + e.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "Перейти к оплате";
      }
    }

    async function loadOrders() {
      const list = document.getElementById("orders-list");
      try {
        const { orders } = await api("/api/orders");
        if (!orders || !orders.length) {
          list.innerHTML = '<div class="card p-6 text-center text-sm" style="color:var(--hint)">У вас пока нет рекламных заказов. Создайте первый!</div>';
          return;
        }
        list.innerHTML = orders.map(o => {
          const st = STATUS_LABELS[o.status] || { text: o.status, cls: "bg-zinc-500/20 text-zinc-300" };
          const canPay = ["draft", "awaiting_payment"].includes(o.status);
          return \`
            <div class="card p-4 space-y-3">
              <div class="flex items-center justify-between">
                <div class="font-bold text-sm">Заказ №\${o.id} · \${PLATFORM_ICONS[o.platform] || o.platform}</div>
                <span class="badge \${st.cls}">\${st.text}</span>
              </div>
              <div class="flex justify-between text-xs" style="color:var(--hint)">
                <span>Срок: \${o.days} дн.</span>
                <span class="font-bold text-sm" style="color:var(--text)">\${o.total_price} \${o.currency}</span>
              </div>
              <div class="flex gap-2 pt-1">
                \${canPay
                  ? \`<button onclick="openPaymentModal(\${o.id})" class="btn-primary py-2.5 text-xs">Оплатить</button>\`
                  : \`<button onclick="openOrderDetails(\${o.id})" class="w-full py-2.5 rounded-xl text-xs font-semibold card">Подробнее / Статистика</button>\`
                }
                <button onclick="repeatOrder(\${o.id})" class="px-3.5 py-2.5 rounded-xl text-xs font-semibold card" title="Повторить">↻</button>
              </div>
            </div>
          \`;
        }).join("");
      } catch (e) {
        list.innerHTML = \`<div class="card p-4 text-center text-xs text-red-400">Ошибка загрузки: \${e.message}</div>\`;
      }
    }

    async function openPaymentModal(orderId) {
      const overlay = document.getElementById("modal-overlay");
      const title = document.getElementById("modal-title");
      const body = document.getElementById("modal-body");
      title.textContent = \`Оплата заказа №\${orderId}\`;
      body.innerHTML = '<div class="py-6 text-center" style="color:var(--hint)">Загрузка способов оплаты...</div>';
      overlay.classList.remove("hidden");

      try {
        const opts = await api(\`/api/orders/\${orderId}/pay-options\`);
        if (!["draft", "awaiting_payment"].includes(opts.status)) {
          body.innerHTML = '<div class="py-4 text-center text-emerald-400 font-semibold">Заказ уже оплачен!</div>';
          return;
        }
        const hasStars = opts.methods.find(m => m.code === "stars");
        const hasCrypto = opts.methods.find(m => m.code === "crypto");

        body.innerHTML = \`
          <div class="p-3.5 rounded-2xl text-center" style="background-color:var(--bg)">
            <div class="text-xs" style="color:var(--hint)">К оплате за кампанию</div>
            <div class="text-2xl font-extrabold mt-1">\${opts.total} \${opts.currency}</div>
          </div>
          <div class="space-y-2.5 pt-1">
            \${hasStars ? \`
              <button onclick="payWith(\${orderId}, 'stars')" class="w-full p-3.5 rounded-2xl font-bold text-white flex items-center justify-between shadow-md" style="background: linear-gradient(135deg, #f59e0b, #d97706);">
                <span>⭐ Оплатить Telegram Stars</span>
                <span>\${hasStars.stars} XTR</span>
              </button>
            \` : ''}
            \${hasCrypto ? \`
              <button onclick="payWith(\${orderId}, 'crypto')" class="w-full p-3.5 rounded-2xl font-bold text-white flex items-center justify-between shadow-md" style="background: linear-gradient(135deg, #0ea5e9, #2563eb);">
                <span>💎 Криптовалюта (Crypto Bot)</span>
                <span>USDT / TON</span>
              </button>
            \` : ''}
            \${(!hasStars && !hasCrypto) ? '<p class="text-center text-xs text-red-400">Способы оплаты временно не настроены администратором.</p>' : ''}
          </div>
          <button onclick="syncOrder(\${orderId})" class="w-full py-2.5 text-xs font-semibold rounded-xl card mt-2">
            Я уже оплатил — проверить статус
          </button>
        \`;
      } catch (e) {
        body.innerHTML = \`<div class="text-red-400 text-center py-4">\${e.message}</div>\`;
      }
    }

    async function payWith(orderId, method) {
      haptic("medium");
      try {
        const res = await api(\`/api/orders/\${orderId}/pay\`, "POST", { method });
        if (method === "stars" && tg?.openInvoice) {
          tg.openInvoice(res.invoice_url, async (status) => {
            if (status === "paid") {
              showToast("Оплата Stars прошла успешно!");
              closeModal();
              switchTab("orders");
            } else if (status === "failed") {
              showToast("Оплата не прошла", true);
            }
          });
        } else if (res.invoice_url) {
          if (tg?.openTelegramLink && res.invoice_url.startsWith("https://t.me/")) {
            tg.openTelegramLink(res.invoice_url);
          } else {
            window.open(res.invoice_url, "_blank");
          }
          showToast("Счёт открыт. После оплаты нажмите «Проверить статус».");
        }
      } catch (e) {
        showToast("Ошибка создания счёта: " + e.message, true);
      }
    }

    async function syncOrder(orderId) {
      try {
        const res = await api(\`/api/orders/\${orderId}/sync\`, "POST");
        const st = STATUS_LABELS[res.status]?.text || res.status;
        showToast("Текущий статус: " + st);
        if (!["draft", "awaiting_payment"].includes(res.status)) {
          closeModal();
          loadOrders();
        }
      } catch (e) {
        showToast(e.message, true);
      }
    }

    async function openOrderDetails(orderId) {
      const overlay = document.getElementById("modal-overlay");
      const title = document.getElementById("modal-title");
      const body = document.getElementById("modal-body");
      title.textContent = \`Кампания №\${orderId}\`;
      body.innerHTML = '<div class="py-6 text-center" style="color:var(--hint)">Загрузка данных...</div>';
      overlay.classList.remove("hidden");

      try {
        const [{ order }, { stats }] = await Promise.all([
          api(\`/api/orders/\${orderId}\`),
          api(\`/api/orders/\${orderId}/stats\`)
        ]);
        const cr = JSON.parse(order.creative_json || "{}");
        const st = STATUS_LABELS[order.status] || { text: order.status, cls: "" };

        const statsHtml = stats.length
          ? stats.map(s => \`<div class="flex justify-between text-xs py-1 border-b" style="border-color:var(--border)"><span>\${s.day}</span><span>Показы: \${s.impressions} · Клики: \${s.clicks}</span></div>\`).join("")
          : '<div class="text-xs py-2" style="color:var(--hint)">Статистика с рекламной площадки появится здесь после старта показов.</div>';

        body.innerHTML = \`
          <div class="flex items-center justify-between">
            <span style="color:var(--hint)">Статус:</span>
            <span class="badge \${st.cls}">\${st.text}</span>
          </div>
          <div class="p-3 rounded-xl space-y-1" style="background-color:var(--bg)">
            <div class="font-bold text-xs">\${cr.headline || ""}</div>
            <div class="text-xs" style="color:var(--hint)">\${cr.text || ""}</div>
            <a href="\${cr.link}" target="_blank" class="text-xs text-blue-400 break-all block pt-1">\${cr.link || ""}</a>
          </div>
          <div>
            <div class="font-bold text-xs mb-1 uppercase" style="color:var(--hint)">Статистика по дням</div>
            \${statsHtml}
          </div>
        \`;
      } catch (e) {
        body.innerHTML = \`<div class="text-red-400 text-center py-4">\${e.message}</div>\`;
      }
    }

    async function repeatOrder(orderId) {
      try {
        const res = await api(\`/api/orders/\${orderId}/repeat\`, "POST");
        showToast(\`Создана копия заказа №\${res.id}\`);
        openPaymentModal(res.id);
      } catch (e) {
        showToast("Не удалось повторить: " + e.message, true);
      }
    }

    async function sendTicket() {
      const subject = document.getElementById("t-subject").value.trim();
      const body = document.getElementById("t-body").value.trim();
      if (!subject || !body) {
        showToast("Заполните тему и текст сообщения", true);
        return;
      }
      try {
        const res = await api("/api/tickets", "POST", { subject, body });
        document.getElementById("t-subject").value = "";
        document.getElementById("t-body").value = "";
        showToast(\`Обращение №\${res.id} отправлено!\`);
      } catch (e) {
        showToast(e.message, true);
      }
    }

    async function loadAdminData() {
      try {
        const [stats, { orders }] = await Promise.all([
          api("/api/admin/stats"),
          api("/api/admin/orders")
        ]);
        document.getElementById("adm-cnt").textContent = stats.orders ?? 0;
        document.getElementById("adm-turn").textContent = Number(stats.turnover || 0).toFixed(0);
        document.getElementById("adm-comm").textContent = Number(stats.commission || 0).toFixed(0);

        const list = document.getElementById("admin-orders-list");
        list.innerHTML = orders.map(o => {
          const st = STATUS_LABELS[o.status] || { text: o.status, cls: "" };
          return \`
            <div class="card p-3.5 space-y-2">
              <div class="flex items-center justify-between">
                <span class="font-bold text-xs">#\${o.id} · \${o.platform} (\${o.username ? '@' + o.username : o.tg_id})</span>
                <span class="badge \${st.cls}">\${st.text}</span>
              </div>
              <div class="flex justify-between items-center text-xs">
                <span style="color:var(--hint)">Сумма: <b>\${o.total_price} \${o.currency}</b> (ком: \${o.commission})</span>
                <div class="flex gap-1.5">
                  \${o.status === 'in_review' ? \`
                    <button onclick="adminSetStatus(\${o.id}, 'active')" class="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-semibold">Запустить</button>
                    <button onclick="adminSetStatus(\${o.id}, 'rejected')" class="px-2.5 py-1 rounded-lg bg-red-600 text-white font-semibold">Отклонить</button>
                  \` : ''}
                  \${o.status === 'rejected' ? \`
                    <button onclick="adminSetStatus(\${o.id}, 'refunded')" class="px-2.5 py-1 rounded-lg bg-pink-600 text-white font-semibold">Возврат</button>
                  \` : ''}
                </div>
              </div>
            </div>
          \`;
        }).join("");
      } catch (e) {
        showToast("Ошибка админки: " + e.message, true);
      }
    }

    async function adminSetStatus(id, status) {
      try {
        const res = await api(\`/api/admin/orders/\${id}/status\`, "POST", { status });
        showToast(\`Заказ #\${id} → \${status}\${res.manual_refund_required ? ' (верните крипту вручную!)' : ''}\`);
        loadAdminData();
      } catch (e) {
        showToast(e.message, true);
      }
    }

    function closeModal() {
      document.getElementById("modal-overlay").classList.add("hidden");
    }

    window.addEventListener("DOMContentLoaded", initApp);
  </script>
</body>
</html>`;

const PAGES: Record<string, [string, string]> = {
  "/": [INDEX_HTML, "text/html; charset=utf-8"],
};

// ===== lib/auth.ts =====
const enc = new TextEncoder();

async function hmac(key: BufferSource, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** Проверка подлинности Telegram Mini App initData (HMAC по схеме WebAppData). Срок жизни снижен до 2 часов (7200с). */
async function verifyInitData(initData: string, botToken: string, maxAgeSec = 7200): Promise<TgUser> {
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) throw new HttpError(401, "bad_init_data");
  p.delete("hash");
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = await hmac(enc.encode("WebAppData"), botToken);
  if (!safeEqual(hex(await hmac(secret, dcs)), hash)) throw new HttpError(401, "bad_signature");
  const age = Date.now() / 1000 - Number(p.get("auth_date") || 0);
  if (!(age >= 0 && age < maxAgeSec)) throw new HttpError(401, "init_data_expired");
  try {
    return JSON.parse(p.get("user") || "");
  } catch {
    throw new HttpError(401, "no_user");
  }
}

interface Session {
  userId: number;
  tgId: number;
  adminRole: string | null;
}

async function upsertUser(env: Env, u: TgUser): Promise<number> {
  await env.DB.prepare(
    "INSERT INTO users (tg_id, username, first_name, language) VALUES (?1,?2,?3,?4) ON CONFLICT(tg_id) DO UPDATE SET username=?2, first_name=?3"
  )
    .bind(u.id, u.username ?? null, u.first_name ?? null, u.language_code ?? "ru")
    .run();
  const user = await env.DB.prepare("SELECT id FROM users WHERE tg_id=?").bind(u.id).first<{ id: number }>();
  return user!.id;
}

async function authenticate(req: Request, env: Env): Promise<Session> {
  const h = req.headers.get("authorization") || "";
  if (!h.startsWith("tma ")) throw new HttpError(401, "unauthorized");
  const u = await verifyInitData(h.slice(4), env.BOT_TOKEN);
  const userId = await upsertUser(env, u);
  if (env.ADMIN_BOOTSTRAP_TG_ID && String(u.id) === env.ADMIN_BOOTSTRAP_TG_ID) {
    await env.DB.prepare("INSERT OR IGNORE INTO admins (tg_id, role) VALUES (?, 'owner')").bind(u.id).run();
  }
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
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now - h.t > windowMs) {
    // Защита от переполнения памяти без полного сброса всех активных лимитов
    if (hits.size > 5000) {
      const oldestKey = hits.keys().next().value;
      if (oldestKey) hits.delete(oldestKey);
    }
    hits.set(key, { n: 1, t: now });
    return;
  }
  if (++h.n > max) throw new HttpError(429, "rate_limited");
}

// ===== lib/pricing.ts =====
interface Quote {
  adBudget: number;
  commission: number;
  total: number;
  daily: number;
  days: number;
  currency: string;
}

function quote(
  opts: { daily?: number; total?: number; days: number },
  commissionPct: number,
  minDaily: number,
  currency: string
): Quote {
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
  const commission = r((adBudget * commissionPct) / 100);
  return { adBudget: r(adBudget), commission, total: r(adBudget + commission), daily: r(daily), days, currency };
}

// ===== lib/notify.ts =====
interface TgResp {
  ok: boolean;
  result?: any;
  description?: string;
  error_code?: number;
}

/** Безопасный вызов Telegram Bot API: перехватывает сетевые ошибки, чтобы BOT_TOKEN не попал в логи исключений. */
async function tg(env: Env, method: string, body: unknown): Promise<TgResp> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await r.json().catch(() => ({ ok: false, description: "bad_response" }))) as TgResp;
  } catch {
    return { ok: false, description: "network_error" };
  }
}

async function notifyUser(env: Env, tgId: number, text: string) {
  try {
    await tg(env, "sendMessage", { chat_id: tgId, text });
  } catch {}
}

async function notifyAdmins(env: Env, text: string) {
  const { results } = await env.DB.prepare("SELECT tg_id FROM admins").all<{ tg_id: number }>();
  await Promise.all(results.map(a => notifyUser(env, a.tg_id, text)));
}

// ===== adapters/platforms.ts =====
interface LaunchResult {
  ok: boolean;
  externalId?: string;
  reason?: string;
}

/**
 * Запуск кампании через официальный API площадки.
 * Пока адаптер не подключён и не включён (platforms.auto_launch=1) — возвращаем ok:false,
 * и заказ уходит на ручную проверку. Успешный запуск НЕ имитируется.
 */
async function launchCampaign(_env: Env, platform: string, _order: Record<string, unknown>): Promise<LaunchResult> {
  switch (platform) {
    case "telegram":
      return { ok: false, reason: "no_public_api_manual_only" };
    case "instagram":
    case "facebook":
      return { ok: false, reason: "meta_adapter_not_configured" };
    case "google":
      return { ok: false, reason: "google_adapter_not_configured" };
    default:
      return { ok: false, reason: "unknown_platform" };
  }
}

// ===== lib/orders.ts =====
const TRANSITIONS: Record<string, string[]> = {
  draft: ["awaiting_payment"],
  awaiting_payment: ["paid", "failed"],
  paid: ["in_review", "launching"],
  in_review: ["approved", "rejected"],
  approved: ["launching", "active", "rejected"],
  launching: ["active", "failed", "in_review"],
  active: ["paused", "completed"],
  paused: ["active", "completed"],
  failed: ["in_review", "refunded"],
  rejected: ["refunded"],
};

/** Статусы, которые выставляет только система (оплата), но не админ вручную. */
const SYSTEM_ONLY_STATUSES = ["draft", "awaiting_payment", "paid"];

async function setStatus(env: Env, orderId: number, to: string, actor: string, note?: string) {
  const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first<{ status: string }>();
  if (!o) throw new Error("order_not_found");
  if (!(TRANSITIONS[o.status] || []).includes(to)) throw new Error(`bad_transition ${o.status}->${to}`);
  await env.DB.batch([
    env.DB.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").bind(to, orderId),
    env.DB.prepare("INSERT INTO order_events (order_id, actor, from_status, to_status, note) VALUES (?,?,?,?,?)").bind(
      orderId,
      actor,
      o.status,
      to,
      note ?? null
    ),
  ]);
}

/**
 * После подтверждённой оплаты (заказ уже атомарно переведён в 'paid' в creditPayment):
 * попытка автозапуска, иначе — ручная проверка. Безопасно вызывать повторно: если заказ уже ушёл дальше 'paid', ничего не делает.
 */
async function afterPaid(env: Env, orderId: number) {
  const o = await env.DB.prepare(
    "SELECT o.*, u.tg_id, p.auto_launch FROM orders o JOIN users u ON u.id=o.user_id JOIN platforms p ON p.code=o.platform WHERE o.id=?"
  )
    .bind(orderId)
    .first<any>();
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
  } else {
    await setStatus(env, orderId, "in_review", "system", "manual_review");
  }
  await notifyUser(env, o.tg_id, `Оплата заказа №${orderId} получена. Мы проверяем материалы и запускаем рекламу вручную.`);
  await notifyAdmins(env, `Новый оплаченный заказ №${orderId} (${o.platform}), сумма ${o.total_price} ${o.currency}. Нужна проверка.`);
}

// ===== payments/payments.ts (Telegram Stars + Crypto Pay) =====
const PROVIDER_STARS = "telegram_stars";
const PROVIDER_CRYPTO = "cryptopay";
const STARS_CURRENCY = "XTR";

interface PaymentRow {
  id: number;
  order_id: number;
  provider: string;
  provider_session_id: string | null;
  amount: number;
  currency: string;
  status: string;
  created_at: string;
  paid_at: string | null;
  payload: string | null;
  user_tg_id: number | null;
  invoice_url: string | null;
  stars_rate: number | null;
  telegram_payment_charge_id: string | null;
  provider_payment_charge_id: string | null;
  paid_asset: string | null;
  paid_amount: string | null;
  note: string | null;
}

const posInt = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
};
const ageSec = (createdAt: string) => (Date.now() - Date.parse(createdAt.replace(" ", "T") + "Z")) / 1000;
const randHex = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)).buffer as ArrayBuffer);
const newPayload = (orderId: number) => `v1:${orderId}:${randHex(12)}`; // <= 128 байт, как требует Telegram
const validPayload = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128;

function starsRate(env: Env): number {
  const n = Number(env.STARS_PER_UNIT);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Целое число Stars (округление вверх, минимум 1). */
function starsFor(total: number, rate: number): number {
  return Math.max(1, Math.ceil(Number((total * rate).toFixed(4))));
}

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
  const { results: old } = await env.DB.prepare(
    "SELECT * FROM payments WHERE order_id=? AND provider=? AND status='pending' ORDER BY id DESC"
  )
    .bind(o.id, PROVIDER_STARS)
    .all<PaymentRow>();
  for (const p of old) {
    const fresh = ageSec(p.created_at) < ttl - 60;
    if (fresh && p.amount === stars && p.invoice_url && p.user_tg_id === s.tgId) {
      return { payment: p, stars, url: p.invoice_url };
    }
    await failPayment(env, p.id, fresh ? "superseded" : "expired");
  }
  const payload = newPayload(o.id);
  const ins = await env.DB.prepare(
    "INSERT INTO payments (order_id,provider,amount,currency,payload,user_tg_id,stars_rate) VALUES (?,?,?,?,?,?,?)"
  )
    .bind(o.id, PROVIDER_STARS, stars, STARS_CURRENCY, payload, s.tgId, rate)
    .run();
  const paymentId = Number(ins.meta.last_row_id);
  const r = await tg(env, "createInvoiceLink", {
    title: `Заказ №${o.id}`.slice(0, 32),
    description: `Реклама V-ONE TARGET, площадка: ${o.platform}`.slice(0, 255),
    payload,
    currency: STARS_CURRENCY,
    prices: [{ label: `Заказ №${o.id}`.slice(0, 32), amount: stars }],
  });
  if (!r.ok || typeof r.result !== "string") {
    console.error("createInvoiceLink failed", r.description);
    await failPayment(env, paymentId, `invoice_failed:${String(r.description || "").slice(0, 120)}`);
    throw new HttpError(502, "invoice_failed");
  }
  await env.DB.prepare("UPDATE payments SET invoice_url=?, provider_session_id=? WHERE id=?")
    .bind(r.result, payload, paymentId)
    .run();
  await moveToAwaitingPayment(env, o, `user:${s.tgId}`);
  const payment = (await env.DB.prepare("SELECT * FROM payments WHERE id=?").bind(paymentId).first<PaymentRow>())!;
  return { payment, stars, url: r.result };
}

const findPaymentByPayload = (env: Env, provider: string, payload: string) =>
  env.DB.prepare("SELECT * FROM payments WHERE provider=? AND payload=?").bind(provider, payload).first<PaymentRow>();

/** pre_checkout_query: Telegram ждёт ответ не дольше 10 секунд. */
async function handlePreCheckout(env: Env, q: any) {
  const answer = (ok: boolean, error?: string) =>
    tg(
      env,
      "answerPreCheckoutQuery",
      ok ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: error }
    );
  try {
    if (q.currency !== STARS_CURRENCY) return await answer(false, "Неверная валюта платежа.");
    if (!validPayload(q.invoice_payload)) return await answer(false, "Счёт недействителен.");
    const p = await findPaymentByPayload(env, PROVIDER_STARS, q.invoice_payload);
    if (!p || p.status !== "pending") {
      return await answer(false, "Счёт недействителен или уже оплачен. Откройте заказ и создайте новый счёт.");
    }
    if (p.user_tg_id !== q.from?.id) return await answer(false, "Этот счёт выписан другому пользователю.");
    if (!Number.isInteger(q.total_amount) || q.total_amount !== p.amount) {
      return await answer(false, "Сумма счёта изменилась. Создайте счёт заново.");
    }
    if (ageSec(p.created_at) > posInt(env.STARS_INVOICE_TTL_SEC, 86400)) {
      await failPayment(env, p.id, "expired");
      return await answer(false, "Срок счёта истёк. Создайте новый.");
    }
    const o = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(p.order_id).first<{ status: string }>();
    if (!o || !["draft", "awaiting_payment"].includes(o.status)) {
      return await answer(false, "Заказ уже оплачен или недоступен для оплаты.");
    }
    return await answer(true);
  } catch (e) {
    console.error("pre_checkout error", e);
    return await answer(false, "Временная ошибка. Попробуйте ещё раз через минуту.");
  }
}

/** successful_payment: единственное место, где Stars-платёж считается подтверждённым. Ошибки пробрасываются -> Telegram повторит доставку. */
async function handleSuccessfulPayment(env: Env, msg: any) {
  const sp = msg.successful_payment;
  const fromId = msg.from?.id;
  const charge = typeof sp.telegram_payment_charge_id === "string" ? sp.telegram_payment_charge_id : "";
  const info = `charge=${charge || "?"} user=${fromId} amount=${sp.total_amount} ${sp.currency}`;
  if (sp.currency !== STARS_CURRENCY || !charge || !validPayload(sp.invoice_payload)) {
    await notifyAdmins(env, `⚠️ Платёж с неверными данными. ${info}`);
    return;
  }
  const p = await findPaymentByPayload(env, PROVIDER_STARS, sp.invoice_payload);
  if (!p) {
    await notifyAdmins(env, `⚠️ Оплата Stars с неизвестным payload. ${info}`);
    return;
  }
  if (p.user_tg_id !== fromId || Number(sp.total_amount) !== p.amount) {
    await notifyAdmins(
      env,
      `⚠️ Оплата Stars не совпала со счётом (платёж #${p.id}, заказ №${p.order_id}, ожидалось ${p.amount} XTR от ${p.user_tg_id}). ${info}`
    );
    return;
  }
  const other = await env.DB.prepare("SELECT id FROM payments WHERE telegram_payment_charge_id=? AND id<>?")
    .bind(charge, p.id)
    .first();
  if (other) {
    await notifyAdmins(env, `⚠️ Повтор charge_id в другом платеже. ${info}`);
    return;
  }
  await creditPayment(env, p, {
    chargeId: charge,
    providerChargeId: typeof sp.provider_payment_charge_id === "string" ? sp.provider_payment_charge_id : null,
  });
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id,provider) VALUES (?,?)")
    .bind(`stars:${charge}`, PROVIDER_STARS)
    .run();
}

async function refundStars(env: Env, p: PaymentRow): Promise<boolean> {
  if (!p.telegram_payment_charge_id || !p.user_tg_id) return false;
  const r = await tg(env, "refundStarPayment", {
    user_id: p.user_tg_id,
    telegram_payment_charge_id: p.telegram_payment_charge_id,
  });
  if (!r.ok) console.error("refundStarPayment failed", r.description);
  return !!r.ok;
}

// ---------- Crypto Pay ----------
async function cryptoApi(env: Env, method: string, params: Record<string, unknown> = {}): Promise<any> {
  if (!env.CRYPTO_PAY_TOKEN) throw new HttpError(501, "crypto_not_configured");
  const base = (env.CRYPTO_PAY_API || "https://pay.crypt.bot/api").replace(/\/+$/, "");
  let d: any;
  try {
    const r = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", "Crypto-Pay-API-Token": env.CRYPTO_PAY_TOKEN },
      body: JSON.stringify(params),
    });
    d = await r.json();
  } catch (e) {
    console.error("crypto api network", method, e);
    throw new HttpError(502, "invoice_failed");
  }
  if (!d?.ok) {
    console.error("crypto api error", method, JSON.stringify(d?.error));
    throw new HttpError(502, "invoice_failed");
  }
  return d.result;
}

async function createCryptoPayment(env: Env, o: any, s: Session) {
  if (!cryptoEnabled(env)) throw new HttpError(501, "crypto_not_configured");
  const ttl = posInt(env.CRYPTO_INVOICE_TTL_SEC, 3600);
  const { results: old } = await env.DB.prepare(
    "SELECT * FROM payments WHERE order_id=? AND provider=? AND status='pending' ORDER BY id DESC"
  )
    .bind(o.id, PROVIDER_CRYPTO)
    .all<PaymentRow>();
  for (const p of old) {
    const age = ageSec(p.created_at);
    if (age < ttl - 120 && p.invoice_url && p.amount === o.total_price && p.currency === o.currency && p.user_tg_id === s.tgId) {
      return { payment: p, url: p.invoice_url };
    }
    if (age > ttl + 300) await failPayment(env, p.id, "expired");
  }
  const payload = newPayload(o.id);
  const ins = await env.DB.prepare(
    "INSERT INTO payments (order_id,provider,amount,currency,payload,user_tg_id) VALUES (?,?,?,?,?,?)"
  )
    .bind(o.id, PROVIDER_CRYPTO, o.total_price, o.currency, payload, s.tgId)
    .run();
  const paymentId = Number(ins.meta.last_row_id);
  const params: Record<string, unknown> = {
    currency_type: "fiat",
    fiat: o.currency,
    amount: String(o.total_price),
    description: `Заказ №${o.id} V-ONE TARGET`,
    payload,
    allow_comments: false,
    allow_anonymous: false,
    expires_in: ttl,
  };
  const assets = (env.CRYPTO_ACCEPTED_ASSETS || "").replace(/\s+/g, "");
  if (assets) params.accepted_assets = assets;
  let inv: any;
  try {
    inv = await cryptoApi(env, "createInvoice", params);
  } catch (e) {
    await failPayment(env, paymentId, "invoice_failed");
    throw e;
  }
  const url = inv?.bot_invoice_url || inv?.mini_app_invoice_url || inv?.web_app_invoice_url;
  if (!inv?.invoice_id || typeof url !== "string") {
    await failPayment(env, paymentId, "invoice_failed:no_url");
    throw new HttpError(502, "invoice_failed");
  }
  await env.DB.prepare("UPDATE payments SET provider_session_id=?, invoice_url=? WHERE id=?")
    .bind(String(inv.invoice_id), url, paymentId)
    .run();
  await moveToAwaitingPayment(env, o, `user:${s.tgId}`);
  const payment = (await env.DB.prepare("SELECT * FROM payments WHERE id=?").bind(paymentId).first<PaymentRow>())!;
  return { payment, url };
}

/** Подтверждение крипто-оплаты: invoice должен совпасть со счётом, который мы выставили (payload, id, сумма, фиат). */
async function settleCryptoInvoice(env: Env, inv: any): Promise<string> {
  if (!inv || inv.status !== "paid") return "ignored";
  if (!validPayload(inv.payload)) {
    await notifyAdmins(env, `⚠️ Оплаченный крипто-счёт без нашего payload: invoice_id=${inv.invoice_id}`);
    return "unknown";
  }
  const p = await findPaymentByPayload(env, PROVIDER_CRYPTO, inv.payload);
  if (!p) {
    await notifyAdmins(env, `⚠️ Оплаченный крипто-счёт не найден в базе: invoice_id=${inv.invoice_id}`);
    return "unknown";
  }
  const idOk = !p.provider_session_id || p.provider_session_id === String(inv.invoice_id);
  const amountOk = inv.currency_type === "fiat" && inv.fiat === p.currency && Math.abs(Number(inv.amount) - p.amount) < 0.005;
  if (!idOk || !amountOk) {
    await notifyAdmins(
      env,
      `⚠️ Крипто-оплата не совпала со счётом (платёж #${p.id}, заказ №${p.order_id}): ожидалось ${p.amount} ${p.currency}, пришло ${inv.amount} ${inv.fiat ?? inv.asset}, invoice_id=${inv.invoice_id}`
    );
    return "mismatch";
  }
  return await creditPayment(env, p, {
    providerChargeId: String(inv.invoice_id),
    paidAsset: inv.paid_asset ?? inv.asset ?? null,
    paidAmount: inv.paid_amount ?? null,
  });
}

/** Подпись Crypto Pay: HMAC-SHA256(тело) с ключом SHA256(токен), заголовок crypto-pay-api-signature. */
async function cryptoWebhook(req: Request, env: Env): Promise<Response> {
  if (!env.CRYPTO_PAY_TOKEN) throw new HttpError(404, "not_found");
  const raw = await req.text();
  const sig = (req.headers.get("crypto-pay-api-signature") || "").toLowerCase();
  const key = await crypto.subtle.digest("SHA-256", enc.encode(env.CRYPTO_PAY_TOKEN));
  if (!sig || !safeEqual(hex(await hmac(key, raw)), sig)) throw new HttpError(401, "bad_signature");
  let upd: any;
  try {
    upd = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "bad_json");
  }
  if (upd?.update_type !== "invoice_paid") return json({ ok: true, ignored: true });
  const res = await settleCryptoInvoice(env, upd.payload);
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id,provider) VALUES (?,?)")
    .bind(`crypto:${upd.update_id ?? upd.payload?.invoice_id}`, PROVIDER_CRYPTO)
    .run();
  return json({ ok: true, result: res });
}

/** Ручная/клиентская сверка: спрашиваем Crypto Pay о неоплаченных счетах заказа (на случай потерянного вебхука). */
async function syncCryptoPayments(env: Env, orderId: number) {
  if (!cryptoEnabled(env)) return;
  const { results } = await env.DB.prepare(
    "SELECT * FROM payments WHERE order_id=? AND provider=? AND status='pending' AND provider_session_id IS NOT NULL"
  )
    .bind(orderId, PROVIDER_CRYPTO)
    .all<PaymentRow>();
  const fresh = results.filter(p => ageSec(p.created_at) < posInt(env.CRYPTO_INVOICE_TTL_SEC, 3600) + 3600);
  if (!fresh.length) return;
  const res = await cryptoApi(env, "getInvoices", { invoice_ids: fresh.map(p => p.provider_session_id).join(",") });
  const items: any[] = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
  for (const inv of items) await settleCryptoInvoice(env, inv);
}

// ---------- Зачисление (общее для Stars и Crypto) ----------
async function creditPayment(
  env: Env,
  p: PaymentRow,
  info: { chargeId?: string | null; providerChargeId?: string | null; paidAsset?: string | null; paidAmount?: string | null }
): Promise<string> {
  const claim = await env.DB.prepare(
    "UPDATE payments SET status='paid', paid_at=datetime('now'), telegram_payment_charge_id=COALESCE(?2,telegram_payment_charge_id), provider_payment_charge_id=COALESCE(?3,provider_payment_charge_id), paid_asset=?4, paid_amount=?5, note=NULL WHERE id=?1 AND status IN ('pending','failed')"
  )
    .bind(p.id, info.chargeId ?? null, info.providerChargeId ?? null, info.paidAsset ?? null, info.paidAmount ?? null)
    .run();
  if (!claim.meta.changes) {
    const cur = await env.DB.prepare("SELECT status, note FROM payments WHERE id=?")
      .bind(p.id)
      .first<{ status: string; note: string | null }>();
    if (cur?.status === "paid" && !cur.note) await afterPaid(env, p.order_id);
    return "duplicate_delivery";
  }
  const o = await env.DB.prepare("SELECT o.status, u.tg_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?")
    .bind(p.order_id)
    .first<{ status: string; tg_id: number }>();
  const prev = o?.status ?? "awaiting_payment";

  // Атомарно переводим заказ в paid и пишем событие
  const [claimOrder] = await env.DB.batch([
    env.DB.prepare("UPDATE orders SET status='paid', updated_at=datetime('now') WHERE id=? AND status IN ('draft','awaiting_payment')").bind(
      p.order_id
    ),
    env.DB.prepare(
      "INSERT INTO order_events (order_id, actor, from_status, to_status, note) SELECT ?, 'system', ?, 'paid', ? WHERE EXISTS (SELECT 1 FROM orders WHERE id=? AND status='paid')"
    ).bind(p.order_id, prev, `payment:${p.provider}:${p.id}`, p.order_id),
  ]);

  if (claimOrder.meta.changes) {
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
    } else {
      await notifyAdmins(
        env,
        `⚠️ Лишний платёж Stars по заказу №${p.order_id} (платёж #${p.id}, charge ${info.chargeId}) — автоматический возврат не удался, верните вручную.`
      );
    }
  } else {
    await notifyAdmins(
      env,
      `⚠️ Лишний крипто-платёж по заказу №${p.order_id} (платёж #${p.id}, ${p.amount} ${p.currency}) — нужен ручной возврат в Crypto Bot.`
    );
    if (o) await notifyUser(env, o.tg_id, `Мы получили лишний платёж по заказу №${p.order_id}. Поддержка свяжется с вами для возврата.`);
  }
  return "not_credited";
}

// ===== routes/client.ts =====
const OBJECTIVES = ["traffic", "website_visits", "subscribers", "reach", "engagement"];
const str = (v: unknown, max: number, req = true) => {
  if (typeof v !== "string") {
    if (req) throw new HttpError(400, "bad_input");
    return "";
  }
  const s = v.trim();
  if ((req && !s) || s.length > max) throw new HttpError(400, "bad_input");
  return s;
};
const num = (v: unknown) => (typeof v === "number" && isFinite(v) && v > 0 ? v : undefined);

/** Разрешаем исключительно HTTPS-ссылки для защиты от Mixed Content и небезопасных редиректов. */
const url = (v: unknown) => {
  const s = str(v, 500);
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") throw 0;
    return s;
  } catch {
    throw new HttpError(400, "bad_url");
  }
};

async function platform(env: Env, code: unknown) {
  const p = await env.DB.prepare("SELECT * FROM platforms WHERE code=? AND enabled=1").bind(code).first<any>();
  if (!p) throw new HttpError(400, "platform_unavailable");
  return p;
}

async function handleClient(req: Request, env: Env, s: Session, path: string): Promise<Response> {
  const m = req.method;
  if (path === "/api/platforms" && m === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT code,title,commission_pct,min_daily_budget,currency FROM platforms WHERE enabled=1"
    ).all();
    return json({ platforms: results });
  }
  if (path === "/api/quote" && m === "POST") {
    const b: any = await readJson(req);
    const p = await platform(env, b.platform);
    return json(
      quote({ daily: num(b.daily_budget), total: num(b.total_budget), days: Number(b.days) }, p.commission_pct, p.min_daily_budget, p.currency)
    );
  }
  if (path === "/api/orders" && m === "POST") {
    const b: any = await readJson(req);
    const p = await platform(env, b.platform);
    if (!OBJECTIVES.includes(b.objective)) throw new HttpError(400, "bad_objective");
    const q = quote(
      { daily: num(b.daily_budget), total: num(b.total_budget), days: Number(b.days) },
      p.commission_pct,
      p.min_daily_budget,
      p.currency
    );
    const geo = {
      country: str(b.geo?.country, 80),
      region: str(b.geo?.region, 80, false),
      city: str(b.geo?.city, 80, false),
      radius_km: num(b.geo?.radius_km) ?? null,
    };
    const age_min = Number(b.audience?.age_min ?? 18),
      age_max = Number(b.audience?.age_max ?? 65);
    if (!(age_min >= 18 && age_max <= 65 && age_min <= age_max)) throw new HttpError(400, "bad_age_range");
    const audience = {
      age_min,
      age_max,
      language: str(b.audience?.language, 10, false),
      interests: (Array.isArray(b.audience?.interests) ? b.audience.interests : [])
        .slice(0, 20)
        .map((x: unknown) => str(x, 60)),
    };
    const creative = {
      headline: str(b.creative?.headline, 80),
      text: str(b.creative?.text, 500),
      link: url(b.creative?.link),
      image_url: b.creative?.image_url ? url(b.creative.image_url) : null,
      video_url: b.creative?.video_url ? url(b.creative.video_url) : null,
    };
    const r = await env.DB.prepare(
      "INSERT INTO orders (user_id,platform,status,objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency) VALUES (?,?, 'draft',?,?,?,?,?,?,?,?,?,?,?)"
    )
      .bind(
        s.userId,
        p.code,
        b.objective,
        JSON.stringify(geo),
        JSON.stringify(audience),
        JSON.stringify(creative),
        q.daily,
        q.adBudget,
        q.days,
        q.adBudget,
        q.commission,
        q.total,
        q.currency
      )
      .run();
    return json({ id: r.meta.last_row_id, quote: q }, 201);
  }
  if (path === "/api/orders" && m === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id,platform,status,objective,ad_budget,commission,total_price,currency,days,created_at FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 100"
    )
      .bind(s.userId)
      .all();
    return json({ orders: results });
  }
  const mo = path.match(/^\/api\/orders\/(\d+)(\/(pay-options|pay|stats|repeat|sync))?$/);
  if (mo) {
    const id = Number(mo[1]);
    const o = await env.DB.prepare("SELECT * FROM orders WHERE id=? AND user_id=?").bind(id, s.userId).first<any>();
    if (!o) throw new HttpError(404, "not_found");
    if (!mo[3] && m === "GET") {
      const ev = await env.DB.prepare("SELECT to_status,created_at FROM order_events WHERE order_id=? ORDER BY id").bind(id).all();
      const pay = await env.DB.prepare("SELECT provider,amount,currency,status,created_at,paid_at FROM payments WHERE order_id=?")
        .bind(id)
        .all();
      return json({ order: o, events: ev.results, payments: pay.results });
    }
    if (mo[3] === "stats" && m === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT day,impressions,clicks,spend,results FROM campaign_stats WHERE order_id=? ORDER BY day"
      )
        .bind(id)
        .all();
      return json({ stats: results });
    }
    if (mo[3] === "pay-options" && m === "GET") {
      const methods: any[] = [];
      const rate = starsRate(env);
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
      if (["draft", "awaiting_payment"].includes(o.status)) {
        try {
          await syncCryptoPayments(env, id);
        } catch (e) {
          console.error("sync error", e);
        }
      }
      const cur = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first<{ status: string }>();
      return json({ status: cur?.status ?? o.status });
    }
    if (mo[3] === "repeat" && m === "POST") {
      // Проверяем, что площадка всё ещё активна, и пересчитываем комиссию/минимум по актуальным правилам
      const p = await platform(env, o.platform);
      const q = quote({ total: o.ad_budget, days: o.days }, p.commission_pct, p.min_daily_budget, p.currency);
      const r = await env.DB.prepare(
        "INSERT INTO orders (user_id,platform,status,objective,geo_json,audience_json,creative_json,daily_budget,total_budget,days,ad_budget,commission,total_price,currency) VALUES (?,?,'draft',?,?,?,?,?,?,?,?,?,?,?)"
      )
        .bind(
          s.userId,
          p.code,
          o.objective,
          o.geo_json,
          o.audience_json,
          o.creative_json,
          q.daily,
          q.adBudget,
          q.days,
          q.adBudget,
          q.commission,
          q.total,
          q.currency
        )
        .run();
      return json({ id: r.meta.last_row_id, quote: q }, 201);
    }
  }
  if (path === "/api/tickets" && m === "POST") {
    const b: any = await readJson(req);
    const t = await env.DB.prepare("INSERT INTO tickets (user_id,subject) VALUES (?,?)").bind(s.userId, str(b.subject, 120)).run();
    await env.DB.prepare("INSERT INTO ticket_messages (ticket_id,author,body) VALUES (?, 'user', ?)")
      .bind(t.meta.last_row_id, str(b.body, 2000))
      .run();
    return json({ id: t.meta.last_row_id }, 201);
  }
  throw new HttpError(404, "not_found");
}

// ===== routes/admin.ts =====
async function handleAdmin(req: Request, env: Env, s: Session, path: string): Promise<Response> {
  requireAdmin(s);
  const m = req.method;
  if (path === "/api/admin/orders" && m === "GET") {
    const st = new URL(req.url).searchParams.get("status");
    const q =
      "SELECT o.id,o.platform,o.status,o.total_price,o.commission,o.currency,o.created_at,u.username,u.tg_id FROM orders o JOIN users u ON u.id=o.user_id" +
      (st ? " WHERE o.status=?" : "") +
      " ORDER BY o.id DESC LIMIT 200";
    const { results } = await (st ? env.DB.prepare(q).bind(st) : env.DB.prepare(q)).all();
    return json({ orders: results });
  }
  const mo = path.match(/^\/api\/admin\/orders\/(\d+)(\/status)?$/);
  if (mo) {
    const id = Number(mo[1]);
    if (!mo[2] && m === "GET") {
      const o = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(id).first();
      if (!o) throw new HttpError(404, "not_found");
      const ev = await env.DB.prepare("SELECT actor,from_status,to_status,note,created_at FROM order_events WHERE order_id=? ORDER BY id")
        .bind(id)
        .all();
      const pay = await env.DB.prepare(
        "SELECT id,provider,amount,currency,status,telegram_payment_charge_id,provider_payment_charge_id,paid_asset,paid_amount,note,created_at,paid_at FROM payments WHERE order_id=? ORDER BY id"
      )
        .bind(id)
        .all();
      return json({ order: o, events: ev.results, payments: pay.results });
    }
    if (mo[2] && m === "POST") {
      requireAdmin(s, ["owner", "manager"]);
      const b: any = await readJson(req);
      if (typeof b.status !== "string") throw new HttpError(400, "bad_input");
      if (SYSTEM_ONLY_STATUSES.includes(b.status)) throw new HttpError(409, "status_system_only");
      const cur = await env.DB.prepare("SELECT status FROM orders WHERE id=?").bind(id).first<{ status: string }>();
      if (!cur) throw new HttpError(404, "not_found");
      if (!(TRANSITIONS[cur.status] || []).includes(b.status)) {
        throw new HttpError(409, `bad_transition ${cur.status}->${b.status}`);
      }
      let manualRefund = false;
      if (b.status === "refunded") {
        const { results: paid } = await env.DB.prepare(
          "SELECT * FROM payments WHERE order_id=? AND status='paid' AND note IS NULL"
        )
          .bind(id)
          .all<PaymentRow>();
        for (const p of paid) {
          if (p.provider === PROVIDER_STARS) {
            if (!(await refundStars(env, p))) throw new HttpError(502, "refund_failed");
            await env.DB.prepare("UPDATE payments SET status='refunded' WHERE id=?").bind(p.id).run();
          } else {
            manualRefund = true;
          }
        }
      }
      if (b.external_campaign_id) {
        await env.DB.prepare("UPDATE orders SET external_campaign_id=? WHERE id=?")
          .bind(String(b.external_campaign_id).slice(0, 100), id)
          .run();
      }
      try {
        await setStatus(
          env,
          id,
          b.status,
          `admin:${s.tgId}`,
          typeof b.note === "string" ? b.note.slice(0, 500) : manualRefund ? "crypto_manual_refund_required" : undefined
        );
      } catch (e) {
        throw new HttpError(409, String((e as Error).message));
      }
      const o = await env.DB.prepare("SELECT u.tg_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?")
        .bind(id)
        .first<{ tg_id: number }>();
      if (o) await notifyUser(env, o.tg_id, `Статус заказа №${id}: ${b.status}`);
      return json({ ok: true, manual_refund_required: manualRefund });
    }
  }
  if (path === "/api/admin/stats" && m === "GET") {
    const r = await env.DB.prepare(
      "SELECT COUNT(*) orders, COALESCE(SUM(CASE WHEN status NOT IN ('draft','awaiting_payment','failed','refunded') THEN total_price END),0) turnover, COALESCE(SUM(CASE WHEN status NOT IN ('draft','awaiting_payment','failed','refunded') THEN commission END),0) commission FROM orders"
    ).first();
    return json(r);
  }
  if (path === "/api/admin/platforms" && m === "GET") {
    return json({ platforms: (await env.DB.prepare("SELECT * FROM platforms").all()).results });
  }
  if (path === "/api/admin/platforms" && m === "POST") {
    requireAdmin(s, ["owner"]);
    const b: any = await readJson(req);
    const cp = Number(b.commission_pct),
      md = Number(b.min_daily_budget);
    if (typeof b.code !== "string" || !isFinite(cp) || cp < 0 || cp > 100 || !isFinite(md) || md <= 0) {
      throw new HttpError(400, "bad_input");
    }
    await env.DB.prepare("UPDATE platforms SET enabled=?, commission_pct=?, min_daily_budget=? WHERE code=?")
      .bind(b.enabled ? 1 : 0, cp, md, b.code)
      .run();
    return json({ ok: true });
  }
  if (path === "/api/admin/admins" && m === "POST") {
    requireAdmin(s, ["owner"]);
    const b: any = await readJson(req);
    if (!["owner", "manager", "support"].includes(b.role) || !Number.isInteger(b.tg_id)) throw new HttpError(400, "bad_input");
    await env.DB.prepare("INSERT INTO admins (tg_id,role) VALUES (?,?) ON CONFLICT(tg_id) DO UPDATE SET role=?")
      .bind(b.tg_id, b.role, b.role)
      .run();
    return json({ ok: true });
  }
  throw new HttpError(404, "not_found");
}

// ===== index.ts =====
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      const ip = req.headers.get("cf-connecting-ip") || "x";
      if (path === "/api/health") return json({ ok: true });
      if ((path === "/api/payments/crypto-webhook" || path === "/api/payments/webhook") && req.method === "POST") {
        return await cryptoWebhook(req, env);
      }
      if ((path === "/tg/webhook" || path.startsWith("/tg/")) && req.method === "POST") {
        return await botWebhook(req, env);
      }
      if (path.startsWith("/api/")) {
        rateLimit(`ip:${ip}`, 120);
        const s = await authenticate(req, env);
        rateLimit(`u:${s.tgId}`, 60);
        return path.startsWith("/api/admin/") ? await handleAdmin(req, env, s, path) : await handleClient(req, env, s, path);
      }
      const pg = PAGES[path];
      if (pg) return new Response(pg[0], { headers: { "content-type": pg[1] } });
      return new Response("Not found", { status: 404 });
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status);
      console.error(e);
      return json({ error: "internal" }, 500);
    }
  },
};

const HELP_TEXT =
  "V-ONE TARGET: реклама в Instagram, Facebook, Google и Telegram.\n\n/start — открыть конструктор рекламы\n/paysupport — помощь по платежам (опишите проблему после команды: /paysupport <текст>)\n/help — эта справка\n\nОплата принимается в Telegram Stars и в криптовалюте.";

async function paySupport(env: Env, msg: any) {
  const chatId = msg.chat.id;
  const from = msg.from;
  if (!from?.id) return;
  const userId = await upsertUser(env, from);
  const { results } = await env.DB.prepare(
    "SELECT p.order_id,p.provider,p.amount,p.currency,p.status,p.telegram_payment_charge_id FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.user_id=? ORDER BY p.id DESC LIMIT 3"
  )
    .bind(userId)
    .all<any>();
  const list = results
    .map(
      p =>
        `• заказ №${p.order_id}: ${p.amount} ${p.currency}, ${p.provider === PROVIDER_STARS ? "Stars" : "крипто"}, ${p.status}${
          p.telegram_payment_charge_id ? `, charge ${p.telegram_payment_charge_id}` : ""
        }`
    )
    .join("\n");
  const rest = String(msg.text || "")
    .trim()
    .replace(/^\S+\s*/, "")
    .slice(0, 1800);
  if (!rest) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `Поддержка по платежам. Опишите проблему одним сообщением: /paysupport <текст> (укажите номер заказа).${
        list ? `\n\nВаши последние платежи:\n${list}` : ""
      }`,
    });
    return;
  }
  const t = await env.DB.prepare("INSERT INTO tickets (user_id,subject) VALUES (?,?)").bind(userId, "Платёж (из бота)").run();
  await env.DB.prepare("INSERT INTO ticket_messages (ticket_id,author,body) VALUES (?, 'user', ?)")
    .bind(t.meta.last_row_id, `${rest}${list ? `\n\nПоследние платежи:\n${list}` : ""}`.slice(0, 2000))
    .run();
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: `Обращение №${t.meta.last_row_id} по платежу принято. Мы ответим в Telegram.`,
  });
  await notifyAdmins(
    env,
    `Новое обращение по платежу №${t.meta.last_row_id} от ${from.username ? "@" + from.username : from.id}: ${rest.slice(0, 300)}`
  );
}

async function botWebhook(req: Request, env: Env): Promise<Response> {
  const got = req.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!env.WEBHOOK_SECRET || !safeEqual(got, env.WEBHOOK_SECRET)) throw new HttpError(401, "bad_secret");
  const u: any = await req.json().catch(() => null);
  if (!u || typeof u !== "object") throw new HttpError(400, "bad_json");
  if (u.pre_checkout_query) {
    await handlePreCheckout(env, u.pre_checkout_query);
    return json({ ok: true });
  }
  const msg = u.message;
  if (msg?.successful_payment) {
    await handleSuccessfulPayment(env, msg);
    return json({ ok: true });
  }
  try {
    if (typeof msg?.text === "string") {
      const cmd = msg.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase();
      if (cmd === "/start") {
        await tg(env, "sendMessage", {
          chat_id: msg.chat.id,
          text: "V-ONE TARGET: запустите рекламу в Instagram, Facebook, Google и Telegram за несколько шагов.",
          reply_markup: { inline_keyboard: [[{ text: "Создать рекламу", web_app: { url: new URL(req.url).origin } }]] },
        });
      } else if (cmd === "/paysupport") await paySupport(env, msg);
      else if (cmd === "/help") await tg(env, "sendMessage", { chat_id: msg.chat.id, text: HELP_TEXT });
      else await notifyUser(env, msg.chat.id, "Нажмите /start, чтобы открыть конструктор рекламы.");
    } else if (msg?.chat?.id) await notifyUser(env, msg.chat.id, "Нажмите /start, чтобы открыть конструктор рекламы.");
  } catch (e) {
    console.error("bot command error", e);
  }
  return json({ ok: true });
}