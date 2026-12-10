const MAX_QUANTITY_QUARTERS = 40000;
const CODE_LENGTH = 10;

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        let schemaReady = false;
        if (env.DB) {
          try {
            await env.DB.prepare("SELECT message_id,quoted_amount,quote_expires_at FROM sessions LIMIT 0").all();
            await env.DB.prepare("SELECT quantity_quarters,quote_expires_at FROM orders LIMIT 0").all();
            await env.DB.prepare("SELECT user_id,message_id FROM ui_messages LIMIT 0").all();
            await env.DB.prepare("SELECT update_id FROM processed_updates LIMIT 0").all();
            schemaReady = true;
          } catch (error) {
            console.error("D1 schema check failed");
          }
        }
        const botTokenConfigured = Boolean(env.BOT_TOKEN);
        const webhookSecretConfigured = Boolean(env.WEBHOOK_SECRET && String(env.WEBHOOK_SECRET).trim());
        const adminsConfigured = adminIds(env).length > 0;
        const d1Configured = Boolean(env.DB);
        const ready = d1Configured && schemaReady && botTokenConfigured &&
          webhookSecretConfigured && adminsConfigured;
        return new Response(JSON.stringify({
          status: ready ? "ok" : "degraded",
          d1Configured,
          schemaReady,
          botTokenConfigured,
          webhookSecretConfigured,
          adminsConfigured
        }), {
          headers: { "content-type": "application/json; charset=utf-8" }
        });
      }
      return new Response("Stars/TON Telegram bot is running.", {
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    const suppliedSecret = String(
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") || ""
    ).trim();
    const configuredSecret = String(env.WEBHOOK_SECRET || "").trim();
    if (!configuredSecret || !suppliedSecret || suppliedSecret !== configuredSecret) {
      console.error("Webhook authentication failed", {
        configuredSecretPresent: Boolean(configuredSecret),
        suppliedSecretPresent: Boolean(suppliedSecret),
        configuredSecretLength: configuredSecret.length,
        suppliedSecretLength: suppliedSecret.length
      });
      return new Response("Unauthorized", { status: 401 });
    }
    if (!env.DB || !env.BOT_TOKEN || !env.ADMIN_IDS) {
      console.error("Missing required Worker configuration");
      return new Response("Missing configuration", { status: 500 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    let updateClaimed = false;
    const updateId = Number.isSafeInteger(update.update_id) ? update.update_id : null;
    try {
      // Requires the processed_updates table from migration.sql.
      if (updateId !== null) {
        const claim = await env.DB.prepare(
          "INSERT OR IGNORE INTO processed_updates(update_id) VALUES (?)"
        ).bind(updateId).run();
        updateClaimed = Boolean(claim.meta && claim.meta.changes === 1);
        if (!updateClaimed) return new Response("ok");
        if (Math.random() < 0.02) {
          await env.DB.prepare(
            "DELETE FROM processed_updates WHERE created_at < datetime('now', '-14 days')"
          ).run();
        }
      }

      if (update.callback_query) {
        await onCallback(update.callback_query, env);
      } else if (update.message) {
        await onMessage(update.message, env);
      }
      return new Response("ok");
    } catch (error) {
      console.error("Update processing failed:", error && error.message ? error.message : "unknown error");
      if (/bot was blocked|user is deactivated|chat not found/i.test(String(error && error.message))) {
        return new Response("ok");
      }
      if (updateClaimed && updateId !== null) {
        try {
          await env.DB.prepare("DELETE FROM processed_updates WHERE update_id=?").bind(updateId).run();
        } catch (cleanupError) {
          console.error("Failed to release update claim");
        }
      }
      // A non-2xx response lets Telegram retry a failed update.
      return new Response("Temporary processing error", { status: 500 });
    }
  }
};

function adminIds(env) {
  return String(env.ADMIN_IDS || "")
    .split(",")
    .map(function (value) { return value.trim(); })
    .filter(function (value) { return /^\d+$/.test(value); });
}

function isAdmin(userId, env) {
  return adminIds(env).includes(String(userId));
}

async function telegram(env, method, body) {
  const response = await fetch(
    "https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }
  );

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("Telegram returned a non-JSON response for " + method);
  }
  if (!response.ok || !result.ok) {
    throw new Error("Telegram " + method + " failed: " + (result.description || response.status));
  }
  return result;
}

async function send(env, chatId, text, replyMarkup) {
  const body = { chat_id: chatId, text: String(text) };
  if (replyMarkup) body.reply_markup = replyMarkup;
  let active = null;
  try {
    active = await env.DB.prepare("SELECT message_id FROM ui_messages WHERE user_id=?")
      .bind(String(chatId)).first();
  } catch (_) {}
  if (active && active.message_id) {
    try {
      return await telegram(env, "editMessageText", {
        chat_id: chatId, message_id: active.message_id, text: String(text),
        reply_markup: replyMarkup || keyboard([])
      });
    } catch (error) {
      if (String(error && error.message || "").includes("message is not modified")) {
        return { ok: true, result: { message_id: active.message_id } };
      }
      console.error("Could not edit active message; sending a replacement");
    }
  }
  const result = await telegram(env, "sendMessage", body);
  await env.DB.prepare(
    "INSERT INTO ui_messages(user_id,message_id,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) " +
    "ON CONFLICT(user_id) DO UPDATE SET message_id=excluded.message_id, updated_at=CURRENT_TIMESTAMP"
  ).bind(String(chatId), result.result.message_id).run();
  return result;
}

function keyboard(rows) {
  return { inline_keyboard: rows };
}

function btn(text, data, style) {
  const button = { text, callback_data: data };
  if (style) button.style = style; // success = سبز، danger = قرمز
  return button;
}

function menuKeyboard() {
  return keyboard([
    [btn("⭐ استارز می‌خوام", "buy:stars", "success")],
    [btn("💎 خرید TON", "buy:ton", "success"), btn("⚡ خرید TRX", "buy:trx", "success")],
    [btn("🔥 قیمت‌ها", "prices", "danger"), btn("📦 سفارش‌هام", "track", "danger")],
    [btn("🔁 مثل دفعه قبل", "repeat:last", "primary")]
  ]);
}

function starsPackageKeyboard(unitPrice) {
  function packageButton(count) {
    const total = money(String(calculateTotalToman(unitPrice, count * 4)));
    return btn("⭐ " + count + " | " + total + " تومان", "stars:pack:" + count, "success");
  }
  return keyboard([
    [packageButton(50), packageButton(100)],
    [packageButton(500)],
    [btn("✏️ مقدار دلخواه", "stars:custom", "primary")],
    [btn("🏠 منوی اصلی", "menu", "danger")]
  ]);
}

function recipientKeyboard(product) {
  const rows = [];
  if (product === "stars") {
    rows.push([btn("👤 برای خودم", "recipient:me", "success")]);
  }
  rows.push([
    btn("🏠 منوی اصلی", "menu", "primary"),
    btn("✖️ بی‌خیال", "cancel", "danger")
  ]);
  return keyboard(rows);
}

function quoteConfirmationKeyboard() {
  return keyboard([
    [{ text: "تأیید و ثبت سفارش", callback_data: "confirm", style: "success" }],
    [{ text: "بازگشت به منو", callback_data: "menu", style: "danger" }],
    [{ text: "لغو سفارش", callback_data: "cancel", style: "danger" }]
  ]);
}

function navigationKeyboard() {
  return keyboard([
    [btn("🏠 منوی اصلی", "menu", "success"), btn("✖️ بی‌خیال", "cancel", "danger")]
  ]);
}

function adminKeyboard() {
  return keyboard([
    [btn("🧾 رسیدهای منتظر بررسی", "admin:pending", "success")],
    [btn("⚙️ قیمت‌ها و پرداخت", "admin:settings")],
    [btn("🏠 منوی اصلی", "menu", "danger")]
  ]);
}

// نوار دکمه‌های ثابت پایین صفحه
const BAR = {
  "⭐ استارز": "buy:stars",
  "💎 TON": "buy:ton",
  "⚡ TRX": "buy:trx",
  "🔥 قیمت‌ها": "prices",
  "📦 سفارش‌هام": "track",
  "🏠 منو": "menu"
};

function barKeyboard() {
  const key = function (text, style) { return { text, style }; };
  return {
    keyboard: [
      [key("⭐ استارز", "success"), key("💎 TON", "success"), key("⚡ TRX", "success")],
      [key("🔥 قیمت‌ها", "danger"), key("📦 سفارش‌هام", "danger"), key("🏠 منو", "danger")]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

async function forgetActiveMessage(env, chatId) {
  await env.DB.prepare("DELETE FROM ui_messages WHERE user_id=?")
    .bind(String(chatId)).run();
}

async function deleteMessage(env, chatId, messageId) {
  try {
    await telegram(env, "deleteMessage", {
      chat_id: chatId,
      message_id: messageId
    });
  } catch (_) {
    // Deletion is best-effort; it must not interrupt the order flow.
  }
}

async function dropActiveMessage(env, chatId) {
  const row = await env.DB.prepare(
    "SELECT message_id FROM ui_messages WHERE user_id=?"
  ).bind(String(chatId)).first();

  // Keep the payment instructions visible until the receipt is submitted.
  const open = await env.DB.prepare(
    "SELECT code FROM orders WHERE user_id=? AND status='awaiting_receipt' LIMIT 1"
  ).bind(String(chatId)).first();

  if (row && row.message_id && !open) {
    await deleteMessage(env, chatId, row.message_id);
  }
  await forgetActiveMessage(env, chatId);
}

function openOrderKeyboard() {
  return keyboard([
    [btn("🗑 لغو سفارش پرداخت‌نشده", "drop", "danger")],
    [btn("🏠 منوی اصلی", "menu", "success")]
  ]);
}

function confirmCancelOrderKeyboard() {
  return keyboard([
    [btn("بله، سفارش پرداخت‌نشده را لغو کن", "drop:confirm", "danger")],
    [btn("نه، برگشت", "menu", "success")]
  ]);
}

// دکمه «منو» کنار کادر تایپ؛ خطای آن نباید ربات را متوقف کند
async function setupBotMenu(env) {
  try {
    await telegram(env, "setMyCommands", {
      commands: [
        { command: "start", description: "🚀 شروع" },
        { command: "menu", description: "🏠 منوی اصلی" },
        { command: "prices", description: "🔥 لیست قیمت‌ها" },
        { command: "orders", description: "📦 سفارش‌های من" },
        { command: "cancel", description: "✖️ لغو" }
      ]
    });
    // Set the default menu button globally instead of repeating it per chat.
    await telegram(env, "setChatMenuButton", { menu_button: { type: "commands" } });
  } catch (error) {
    console.error("Could not set up bot menu");
  }
}

async function showWelcome(env, chatId, name) {
  if (isAdmin(chatId, env)) await setupBotMenu(env);
  await forgetActiveMessage(env, chatId);
  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: "سلام " + (name || "رفیق") + " 👋✨\n\nخوش اومدی! دکمه‌های پایین همیشه دم دستته 👇",
    reply_markup: barKeyboard()
  });
  // Keep the welcome message static; this menu is the message edited during purchase.
  return showMenu(env, chatId);
}

async function showMenu(env, chatId) {
  return send(env, chatId,
    "🛍 خب، چی بزنیم؟\n\n" +
    "⭐ استارز\n\n" +
    "💎 TON\n\n" +
    "⚡ ترون TRX\n\n" +
    "یکی رو انتخاب کن 👇",
    menuKeyboard());
}

function money(value) {
  const [whole, fraction] = String(value).split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, "٬") + (fraction ? "." + fraction : "");
}

async function showPrices(env, chatId) {
  const items = [
    { key: "stars", title: "⭐ استارز تلگرام", unit: "استارز", packs: [50, 100, 500, 1000] },
    { key: "ton", title: "💎 تون کوین (TON)", unit: "TON", packs: [1, 5, 10] },
    { key: "trx", title: "⚡ ترون (TRX)", unit: "TRX", packs: [10, 50, 100] }
  ];
  const prices = await Promise.all(items.map(function (item) {
    return getSetting(env, item.key + "_price");
  }));
  const sections = [];
  for (const [index, item] of items.entries()) {
    const price = parsePrice(prices[index]);
    if (price === null) {
      sections.push(item.title + "\n⏳ به‌زودی…");
      continue;
    }
    const packs = item.packs.map(function (count) {
      return "▫️ " + count + " " + item.unit + "  ←  " +
        money(calculateTotalToman(price, count * 4)) + " تومان";
    });
    sections.push(item.title + "\nهر واحد: " + money(formatAmount(price)) + " تومان\n\n" + packs.join("\n"));
  }
  return send(env, chatId,
    "🔥 لیست قیمت امروز 🔥\n\n" + sections.join("\n\n➖➖➖➖➖\n\n") +
    "\n\n💡 مقدار دلخواه هم میشه (تا 10000)\n⭐ استارز: عدد کامل | TON و TRX: مضرب 0.25\n" +
    "🧾 بعد از واریز، رسید رو بفرست تا بررسی بشه.",
    menuKeyboard());
}

async function startPurchase(env, chatId, userId, product) {
  const open = await env.DB.prepare(
    "SELECT code FROM orders WHERE user_id=? AND status IN ('awaiting_receipt','pending_review','paid') LIMIT 1"
  ).bind(String(userId)).first();
  if (open) {
    await clearSession(env, userId);
    return send(env, chatId,
      "⏳ یک سفارش باز دارید. ابتدا وضعیت همان سفارش را پیگیری کنید یا رسید آن را ارسال کنید.",
      openOrderKeyboard());
  }

  if (product === "stars") {
    return showStarsPackages(env, chatId, userId);
  }

  await setSession(env, userId, "quantity", product);
  return send(env, chatId,
    progressBar(1) + "\n\n🛒 خرید " + productTitle(product) +
    "\n\nچند تا می‌خوای؟ 🤔\n\nاز 0.25 تا 10000 (مضرب 0.25)\nمثلاً: 12.5",
    navigationKeyboard());
}

async function showStarsPackages(env, chatId, userId, notice) {
  await setSession(env, userId, "stars_pack", "stars");
  const unitPrice = parsePrice(await getSetting(env, "stars_price"));
  if (unitPrice === null) {
    return send(env, chatId,
      "قیمت استارز هنوز توسط مدیر تنظیم نشده است. لطفاً بعداً دوباره تلاش کنید.",
      navigationKeyboard());
  }
  const expiresAt = createQuoteExpiry();
  await env.DB.prepare(
    "UPDATE sessions SET quoted_amount=?,quote_expires_at=?,updated_at=CURRENT_TIMESTAMP WHERE user_id=?"
  ).bind(String(unitPrice), expiresAt, String(userId)).run();
  return send(env, chatId,
    (notice ? notice + "\n\n" : "") +
    progressBar(1) + "\n\n⭐ بسته استارز را انتخاب کن؛ قیمت روی دکمه‌ها برای 15 دقیقه قفل شده است." +
    "\n⏳ اعتبار قیمت تا " + formatQuoteExpiry(expiresAt) + " است.",
    starsPackageKeyboard(unitPrice));
}

async function getSetting(env, key) {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE key=?"
  ).bind(key).first();
  return row ? row.value : null;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings(key,value) VALUES(?,?) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(key, value).run();
}

async function getSession(env, userId) {
  return env.DB.prepare(
    "SELECT state, product, quantity, recipient, message_id, quoted_amount, quote_expires_at FROM sessions WHERE user_id=?"
  ).bind(String(userId)).first();
}

async function setSession(env, userId, state, product) {
  await env.DB.prepare(
    "INSERT INTO sessions(user_id,state,product,quantity,recipient,message_id,quoted_amount,quote_expires_at,updated_at) " +
    "VALUES(?,?,?,NULL,NULL,NULL,NULL,NULL,CURRENT_TIMESTAMP) " +
    "ON CONFLICT(user_id) DO UPDATE SET state=excluded.state, product=excluded.product, " +
    "quantity=NULL, recipient=NULL, quoted_amount=NULL, quote_expires_at=NULL, updated_at=CURRENT_TIMESTAMP"
  ).bind(String(userId), state, product || null).run();
}

async function clearSession(env, userId) {
  await env.DB.prepare("DELETE FROM sessions WHERE user_id=?")
    .bind(String(userId)).run();
}

function normalizeDigits(value) {
  return String(value).replace(/[۰-۹٠-٩]/g, function (digit) {
    const code = digit.charCodeAt(0);
    if (code >= 0x06F0 && code <= 0x06F9) return String(code - 0x06F0);
    return String(code - 0x0660);
  });
}

function parseCommand(text) {
  if (!text || text.charAt(0) !== "/") return null;
  const first = text.split(/\s+/, 1)[0];
  return first.split("@", 1)[0].toLowerCase();
}

function parseQuantityQuarters(value) {
  const text = normalizeDigits(value).trim().replace(/[,٫/]/g, ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const hundredths = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(hundredths) || hundredths < 25 || hundredths > 1000000 || hundredths % 25 !== 0) return null;
  return hundredths / 25;
}
function formatQuantity(quarters) {
  const whole = Math.floor(Number(quarters) / 4);
  const remainder = Number(quarters) % 4;
  return remainder ? String(whole) + "." + (remainder === 1 ? "25" : remainder === 2 ? "5" : "75") : String(whole);
}
function progressBar(stage) {
  const stages = ["انتخاب محصول", "تعداد", "گیرنده", "تأیید", "پرداخت"];
  const index = Math.max(0, Math.min(4, stage));
  return "[" + "■".repeat(index + 1) + "□".repeat(4 - index) + "] " + (index + 1) + "/5 — " + stages[index];
}
function formatQuoteExpiry(expiresAt) {
  const date = new Date(expiresAt || "");
  if (!Number.isFinite(date.getTime())) {
    return "در سفارش قدیمی ثبت نشده؛ پیش از پرداخت با پشتیبانی هماهنگ کنید";
  }
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(date);
  return formatted + " (به وقت تهران)";
}

function createQuoteExpiry() {
  return new Date(Date.now() + 15 * 60 * 1000).toISOString();
}

async function saveQuoteAndShow(env, chatId, userId, product, quantityQuarters, recipient, notice, lockedUnitPrice, lockedExpiresAt) {
  const lockExpiry = new Date(lockedExpiresAt || "").getTime();
  const lockIsValid = /^\d+$/.test(String(lockedUnitPrice || "")) &&
    Number.isFinite(lockExpiry) && lockExpiry > Date.now();
  let unitPrice = lockIsValid ? BigInt(String(lockedUnitPrice)) :
    parsePrice(await getSetting(env, product + "_price"));
  if (unitPrice === null) {
    return send(env, chatId, "قیمت این محصول هنوز توسط مدیر تنظیم نشده است.", navigationKeyboard());
  }

  let effectiveNotice = notice || "";
  let expiresAt = lockIsValid ? lockedExpiresAt : createQuoteExpiry();
  if (lockedUnitPrice && !lockIsValid) {
    effectiveNotice = (effectiveNotice ? effectiveNotice + "\n\n" : "") +
      "⏰ مهلت قیمت قبلی تمام شد؛ مبلغ با قیمت فعلی محاسبه شد.";
  }
  const amount = String(calculateTotalToman(unitPrice, quantityQuarters));
  await env.DB.prepare(
    "INSERT INTO sessions(user_id,state,product,quantity,recipient,message_id,quoted_amount,quote_expires_at,updated_at) " +
    "VALUES(?,'confirm',?,?,?,NULL,?,?,CURRENT_TIMESTAMP) " +
    "ON CONFLICT(user_id) DO UPDATE SET state='confirm',product=excluded.product,quantity=excluded.quantity," +
    "recipient=excluded.recipient,quoted_amount=excluded.quoted_amount,quote_expires_at=excluded.quote_expires_at," +
    "updated_at=CURRENT_TIMESTAMP"
  ).bind(String(userId), product, quantityQuarters, recipient, amount, expiresAt).run();

  const text = (effectiveNotice ? effectiveNotice + "\n\n" : "") +
    progressBar(3) + "\nمحصول: " + productTitle(product) +
    "\nتعداد: " + formatQuantity(quantityQuarters) +
    "\nگیرنده: " + recipient +
    "\nمبلغ نهایی: " + amount + " تومان" +
    "\n⏳ این قیمت تا " + formatQuoteExpiry(expiresAt) + " معتبر است." +
    "\nبرای ثبت سفارش، تأیید را بزنید.";
  return send(env, chatId, text, quoteConfirmationKeyboard());
}

function paymentInstructions(product, quantityQuarters, amount, paymentDetails, expiresAt) {
  return progressBar(4) + "\nسفارش ثبت شد.\n" +
    "محصول: " + productTitle(product) + "\n" +
    "تعداد: " + formatQuantity(quantityQuarters) + "\n" +
    "مبلغ: " + amount + " تومان\n" +
    "⏳ این قیمت تا " + formatQuoteExpiry(expiresAt) + " معتبر است.\n\n" +
    "اطلاعات پرداخت:\n" + (paymentDetails || "اطلاعات پرداخت هنوز توسط مدیر تنظیم نشده است.") +
    "\n\nپس از واریز، فیش واریزی را ارسال کنید تا مدیران بررسی کنند.";
}

function parsePrice(value) {
  let text = String(value || "").trim();
  if (/^\d{1,3}([,٬]\d{3})+(\.\d+)?$/.test(text)) {
    text = text.replace(/[,٬]/g, "");
  }
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return null;
  const pieces = text.split(".");
  const whole = BigInt(pieces[0]);
  const fraction = BigInt((pieces[1] || "").padEnd(6, "0") || "0");
  const micros = whole * 1000000n + fraction;
  return micros > 0n ? micros : null;
}

function formatAmount(micros) {
  const whole = micros / 1000000n;
  const fraction = String(micros % 1000000n).padStart(6, "0").replace(/0+$/, "");
  return fraction ? String(whole) + "." + fraction : String(whole);
}
function calculateTotalToman(unitPriceMicros, quantityQuarters) {
  // Prices are stored as millionths; quantities are stored as quarter-units.
  // Round half-up to a whole toman, with a minimum charge of 1 toman.
  const numerator = unitPriceMicros * BigInt(quantityQuarters);
  const rounded = (numerator + 2000000n) / 4000000n;
  return rounded > 0n ? rounded : 1n;
}

function productTitle(product) {
  return product === "stars" ? "استارز ⭐" : product === "trx" ? "ترون TRX" : "TON";
}

function decodeBase58(value) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return null;
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const bytes = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === "1") zeroes++;
  return new Uint8Array(new Array(zeroes).fill(0).concat(bytes));
}

async function isValidRecipient(product, text) {
  if (product === "stars") {
    return /^(@?[A-Za-z][A-Za-z0-9_]{4,31}|\d{5,15})$/.test(text);
  }

  if (product === "trx") {
    // TRON wallets commonly share Base58Check addresses (T...).
    if (/^41[0-9a-fA-F]{40}$/.test(text)) return true; // API hex representation
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(text)) return false;
    const decoded = decodeBase58(text);
    if (!decoded || decoded.length !== 25 || decoded[0] !== 0x41) return false;
    const payload = decoded.slice(0, 21);
    const hash1 = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
    const hash2 = new Uint8Array(await crypto.subtle.digest("SHA-256", hash1));
    for (let i = 0; i < 4; i++) {
      if (hash2[i] !== decoded[21 + i]) return false;
    }
    return true;
  }

  // TON raw format: signed 8-bit workchain + 64 hexadecimal digits.
  const raw = /^(-?\d+):([0-9a-fA-F]{64})$/.exec(text);
  if (raw) {
    const workchain = Number(raw[1]);
    return Number.isInteger(workchain) && workchain >= -128 && workchain <= 127;
  }
  // TON DNS names are accepted by syntax; resolution is not performed here.
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}\.ton$/i.test(text) ||
      /^[a-z0-9](?:[a-z0-9-]{2,61}[a-z0-9])?\.ton$/i.test(text)) {
    return true;
  }

  // Mainnet friendly addresses are exactly 48 Base64/Base64URL characters.
  // Validate both the mainnet flag and CRC16 checksum, rather than prefix alone.
  if (!/^[EU][A-Za-z0-9+/_-]{47}$/.test(text)) return false;
  try {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64);
    if (binary.length !== 36) return false;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (bytes[0] !== 0x11 && bytes[0] !== 0x51) return false;
    let crc = 0;
    for (let i = 0; i < 34; i++) {
      crc ^= bytes[i] << 8;
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
      }
    }
    return bytes[34] === ((crc >> 8) & 0xff) && bytes[35] === (crc & 0xff);
  } catch (_) {
    return false;
  }
}

function statusTitle(status) {
  const titles = {
    awaiting_receipt: "در انتظار پرداخت و ارسال رسید",
    pending_review: "👀 در حال بررسی رسید",
    paid: "✅ پرداخت تأیید شد؛ در انتظار ارسال",
    completed: "🚀 ارسال شد",
    rejected: "پرداخت رد شده",
    cancelled: "لغو شده",
    expired: "اعتبار قیمت تمام شده"
  };
  return titles[status] || "نامشخص";
}

function trackingText(status) {
  if (status === "awaiting_receipt") {
    return "⏳ منتظر پرداخت و ارسال رسید هستیم.";
  }
  if (status === "pending_review") {
    return "🧾 رسید دریافت شد\n👀 در حال بررسی پرداخت توسط مدیر\n⏳ پس از تأیید، سفارش ارسال می‌شود.";
  }
  if (status === "paid") {
    return "🧾 رسید دریافت شد\n✅ پرداخت تأیید شد\n📦 سفارش در انتظار ارسال است.";
  }
  if (status === "completed") {
    return "🧾 رسید دریافت شد\n✅ پرداخت تأیید شد\n🚀 سفارش ارسال شد\n🎉 سفارش شما با موفقیت تکمیل شد!";
  }
  if (status === "rejected") return "❌ رسید یا پرداخت تأیید نشد. برای هماهنگی با پشتیبانی تماس بگیرید.";
  if (status === "cancelled") return "سفارش لغو شده است.";
  if (status === "expired") return "⏰ اعتبار قیمت سفارش تمام شده است. پیش از پرداخت، سفارش جدید ثبت کنید.";
  return "وضعیت سفارش مشخص نیست.";
}

async function lookupOrder(env, userId, code) {
  return env.DB.prepare(
    "SELECT code, product, COALESCE(quantity_quarters, quantity * 4) AS quantity_quarters, recipient, amount, status, created_at " +
    "FROM orders WHERE code=? AND user_id=?"
  ).bind(code, String(userId)).first();
}

async function sendMyOrders(env, chatId, userId) {
  const result = await env.DB.prepare(
    "SELECT product,COALESCE(quantity_quarters, quantity * 4) AS quantity_quarters,amount,status " +
    "FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 5"
  ).bind(String(userId)).all();
  const orders = result.results || [];
  if (!orders.length) {
    return send(env, chatId, "هنوز سفارشی برای شما ثبت نشده است.", menuKeyboard());
  }
  const lines = orders.map(function (order) {
    return productTitle(order.product) + " × " + formatQuantity(order.quantity_quarters) +
      "\n💰 " + money(order.amount) + " تومان\n📍 " + statusTitle(order.status) +
      "\n" + trackingText(order.status);
  });
  return send(env, chatId, "📦 آخرین سفارش‌هات:\n\n" + lines.join("\n\n"), menuKeyboard());
}

async function sendOrderStatus(env, chatId, userId, code) {
  const order = await lookupOrder(env, userId, code);
  if (!order) {
    return send(env, chatId, "سفارشی با این کد برای حساب شما پیدا نشد.", menuKeyboard());
  }
  return send(
    env,
    chatId,
    "وضعیت سفارش شما:\n" +
      "محصول: " + productTitle(order.product) + "\n" +
      "تعداد: " + formatQuantity(order.quantity_quarters) + "\n" +
      "مبلغ: " + order.amount + " تومان\n" +
      "وضعیت: " + statusTitle(order.status) + "\n\n" +
      trackingText(order.status),
    menuKeyboard()
  );
}

async function repeatLastOrder(env, chatId, userId) {
  const open = await env.DB.prepare(
    "SELECT code FROM orders WHERE user_id=? AND status IN ('awaiting_receipt','pending_review','paid') LIMIT 1"
  ).bind(String(userId)).first();
  if (open) {
    return send(env, chatId,
      "⏳ یک سفارش باز دارید. بعد از تعیین تکلیف آن می‌توانید سفارش قبلی را تکرار کنید.",
      openOrderKeyboard());
  }

  const previous = await env.DB.prepare(
    "SELECT product,COALESCE(quantity_quarters, quantity * 4) AS quantity_quarters,recipient " +
    "FROM orders WHERE user_id=? AND status NOT IN ('cancelled','rejected','expired') " +
    "ORDER BY created_at DESC LIMIT 1"
  ).bind(String(userId)).first();

  if (!previous) {
    return send(env, chatId, "هنوز سفارش قبلی قابل تکراری ندارید.", menuKeyboard());
  }

  return saveQuoteAndShow(
    env, chatId, userId, previous.product,
    Number(previous.quantity_quarters), previous.recipient,
    "🔁 سفارش قبلی بارگذاری شد. مبلغ با قیمت فعلی محاسبه شده و برای 15 دقیقه معتبر است."
  );
}

async function handlePhoto(message, env, userId) {
  const waiting = await env.DB.prepare(
    "SELECT code,quote_expires_at FROM orders WHERE user_id=? AND status='awaiting_receipt' " +
    "ORDER BY created_at DESC LIMIT 2"
  ).bind(String(userId)).all();
  const waitingOrders = waiting.results || [];
  if (!waitingOrders.length) {
    return send(env, message.chat.id,
      "سفارشِ منتظر رسیدی پیدا نشد. ابتدا سفارش ثبت کنید.",
      menuKeyboard());
  }
  if (waitingOrders.length > 1) {
    return send(env, message.chat.id,
      "چند سفارش در انتظار رسید دارید. برای جلوگیری از اتصال رسید به سفارش اشتباه، لطفاً با پشتیبانی هماهنگ کنید.",
      menuKeyboard());
  }
  const order = waitingOrders[0];

  const photos = message.photo || [];
  const photo = photos[photos.length - 1];
  if (!photo || !photo.file_id) {
    return send(env, message.chat.id, "تصویر رسید دریافت نشد. دوباره عکس را ارسال کنید.");
  }

  const updated = await env.DB.prepare(
    "UPDATE orders SET receipt_file_id=?, status='pending_review' " +
    "WHERE code=? AND status='awaiting_receipt'"
  ).bind(photo.file_id, order.code).run();

  if (!updated.meta || updated.meta.changes !== 1) {
    return send(env, message.chat.id,
      "این سفارش قبلاً برای بررسی ارسال شده است.",
      menuKeyboard());
  }

  let deliveredToAdmin = false;
  for (const adminId of adminIds(env)) {
    try {
      await telegram(env, "sendPhoto", {
        chat_id: adminId,
        photo: photo.file_id,
        caption: "رسید واریزی — کد اختصاصی سفارش: " + order.code + "\nمشتری: " + userId +
          (order.quote_expires_at && Date.now() > new Date(order.quote_expires_at).getTime()
            ? "\n⚠️ رسید پس از پایان اعتبار قیمت ارسال شده؛ زمان و مبلغ واریز را بررسی کنید."
            : "") +
          "\nکد فقط برای مدیران است؛ پیش از تحویل ارز تطبیق دهید.",
        reply_markup: keyboard([[
          { text: "تأیید پرداخت", callback_data: "approve:" + order.code, style: "success" },
          { text: "رد پرداخت", callback_data: "reject:" + order.code, style: "danger" }
        ]])
      });
      deliveredToAdmin = true;
    } catch (error) {
      console.error("Could not notify an admin about receipt");
    }
  }

  const suffix = deliveredToAdmin
    ? "🧾 رسید دریافت شد.\n\n" + trackingText("pending_review")
    : "🧾 رسید ذخیره شد، اما اعلان مدیر ناموفق بود. لطفاً با پشتیبانی تماس بگیرید.";
  return send(env, message.chat.id, suffix, menuKeyboard());
}

async function onMessage(message, env) {
  if (!message || !message.chat || !message.from) return;
  if (message.chat.type && message.chat.type !== "private") return;

  const chatId = message.chat.id;
  const userId = String(message.from.id);
  // Remove user text from the visible chat; commands/menu taps also reset the active UI.
  if (message.text) {
    await deleteMessage(env, chatId, message.message_id);
    const incomingText = message.text.trim();
    if (incomingText.startsWith("/") ||
        Object.prototype.hasOwnProperty.call(BAR, incomingText)) {
      await dropActiveMessage(env, chatId);
    }
  } else {
    // Incoming photos/files get a separate response instead of editing the previous menu.
    await forgetActiveMessage(env, chatId);
  }

  const text = normalizeDigits((message.text || "").trim());
  const command = parseCommand(text);

  // Commands are handled before session states so users can always escape a flow.
  const action = Object.prototype.hasOwnProperty.call(BAR, message.text || "") ? BAR[message.text] : null;
  if (command === "/start") {
    await clearSession(env, userId);
    return showWelcome(env, chatId, message.from.first_name);
  }
  if (command === "/menu" || command === "/cancel" || action === "menu") {
    await clearSession(env, userId);
    return showMenu(env, chatId);
  }
  if (command === "/prices" || action === "prices") {
    await clearSession(env, userId);
    return showPrices(env, chatId);
  }
  if (action === "track") {
    await clearSession(env, userId);
    return sendMyOrders(env, chatId, userId);
  }
  if (action) return startPurchase(env, chatId, userId, action.split(":")[1]);
  if (command === "/track") {
    await clearSession(env, userId);
    return sendMyOrders(env, chatId, userId);
  }
  if (command === "/myid") {
    return send(env, chatId, "شناسه عددی تلگرام شما: " + userId);
  }
  if (command === "/orders" || command === "/myorders") {
    return sendMyOrders(env, chatId, userId);
  }
  if (command === "/admin") {
    if (!isAdmin(userId, env)) {
      return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    }
    await clearSession(env, userId);
    return send(env, chatId, "پنل مدیریت فروشگاه:", adminKeyboard());
  }

  if (command === "/setstarsprice" || command === "/settonprice" || command === "/settrxprice") {
    if (!isAdmin(userId, env)) return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    const value = text.split(/\s+/).slice(1).join(" ");
    const micros = parsePrice(value);
    if (micros === null) {
      return send(env, chatId, "قیمت معتبر را به تومان وارد کنید؛ نمونه: /setstarsprice 12500");
    }
    const key = command === "/setstarsprice" ? "stars_price" : command === "/settrxprice" ? "trx_price" : "ton_price";
    await setSetting(env, key, value);
    return send(env, chatId, "قیمت " +
      (key === "stars_price" ? "استارز" : key === "trx_price" ? "ترون TRX" : "TON") +
      " ثبت شد: " + value + " تومان", adminKeyboard());
  }
  if (command === "/setpayment") {
    if (!isAdmin(userId, env)) return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    const value = text.replace(/^\/setpayment(?:@\w+)?\s*/i, "").trim();
    if (!value || value.length > 1000) {
      return send(env, chatId, "اطلاعات پرداخت را بعد از دستور وارد کنید.\nنمونه: /setpayment شماره کارت یا آدرس کیف پول");
    }
    await setSetting(env, "payment_details", value);
    return send(env, chatId, "اطلاعات پرداخت ذخیره شد.", adminKeyboard());
  }

  if (message.photo) return handlePhoto(message, env, userId);
  if (!text) return send(env, chatId, "📸 رسید را به‌صورت عکس ارسال کنید، نه فایل.", menuKeyboard());

  const session = await getSession(env, userId);

  if (session && session.state === "stars_pack") {
    const lockExpiry = new Date(session.quote_expires_at || "").getTime();
    if (!/^\d+$/.test(String(session.quoted_amount || "")) ||
        !Number.isFinite(lockExpiry) || lockExpiry <= Date.now()) {
      return showStarsPackages(env, chatId, userId,
        "⏰ مهلت قیمت قبلی تمام شد؛ قیمت‌های تازه را انتخاب کنید.");
    }
    return send(env, chatId,
      "⭐ یکی از بسته‌های استارز را انتخاب کنید یا «مقدار دلخواه» را بزنید.",
      starsPackageKeyboard(BigInt(session.quoted_amount)));
  }

  // Tracking mode has priority over the order-entry states.
  if (session && session.state === "tracking") {
    if (!/^\d{10}$/.test(text)) {
      return send(env, chatId,
        "کد پیگیری باید دقیقاً 10 رقم باشد. برای خروج، منوی اصلی را بزنید.",
        navigationKeyboard());
    }
    await clearSession(env, userId);
    return sendOrderStatus(env, chatId, userId, text);
  }

  // A 10-digit code is also accepted without entering tracking mode.
  if (/^\d{10}$/.test(text) && !session) {
    return sendOrderStatus(env, chatId, userId, text);
  }

  if (session && session.state === "admin_stars_price") {
    if (!isAdmin(userId, env)) return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    const micros = parsePrice(text);
    if (micros === null) return send(env, chatId, "قیمت معتبر را به تومان وارد کنید؛ نمونه: 12500");
    await setSetting(env, "stars_price", text);
    await clearSession(env, userId);
    return send(env, chatId, "قیمت استارز ذخیره شد: " + text + " تومان", adminKeyboard());
  }

  if (session && session.state === "admin_trx_price") {
    if (!isAdmin(userId, env)) return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    const micros = parsePrice(text);
    if (micros === null) return send(env, chatId, "قیمت معتبر وارد کنید؛ نمونه: 12.5");
    await setSetting(env, "trx_price", text);
    await clearSession(env, userId);
    return send(env, chatId, "قیمت ترون TRX ذخیره شد: " + text + " تومان", adminKeyboard());
  }

  if (session && session.state === "admin_ton_price") {
    if (!isAdmin(userId, env)) return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    const micros = parsePrice(text);
    if (micros === null) return send(env, chatId, "قیمت معتبر وارد کنید؛ نمونه: 12.5");
    await setSetting(env, "ton_price", text);
    await clearSession(env, userId);
    return send(env, chatId, "قیمت TON ذخیره شد: " + text + " تومان", adminKeyboard());
  }

  if (session && session.state === "admin_payment_details") {
    if (!isAdmin(userId, env)) return send(env, chatId, "شما دسترسی مدیریت ندارید.");
    if (text.length > 1000) return send(env, chatId, "اطلاعات پرداخت حداکثر 1000 نویسه باشد.");
    await setSetting(env, "payment_details", text);
    await clearSession(env, userId);
    return send(env, chatId, "اطلاعات پرداخت ذخیره شد.", adminKeyboard());
  }

  if (session && session.state === "quantity") {
    const quantity = parseQuantityQuarters(text);
    if (session.product === "stars" &&
        (quantity === null || quantity % 4 !== 0 || quantity > MAX_QUANTITY_QUARTERS)) {
      return send(env, chatId, "⭐ تعداد استارز باید عدد کامل بین 1 تا 10000 باشد.", navigationKeyboard());
    }
    if (quantity === null || quantity > MAX_QUANTITY_QUARTERS) {
      return send(env, chatId,
        "تعداد باید بین 0.25 تا 10000 و مضرب 0.25 باشد. مثال: 2.25",
        navigationKeyboard());
    }
    await env.DB.prepare(
      "UPDATE sessions SET state='recipient', quantity=?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?"
    ).bind(quantity, userId).run();
    const prompt = progressBar(2) + "\n" + (session.product === "stars"
      ? "آیدی عددی یا نام کاربری تلگرامِ گیرنده استارز را ارسال کنید؛ یا دکمه «برای خودم» را بزنید."
      : "آدرس کیف پول " + (session.product === "trx" ? "TRON (TRX)" : "TON") + " گیرنده را ارسال کنید.");
    return send(env, chatId, prompt, recipientKeyboard(session.product));
  }

  if (session && session.state === "recipient") {
    if (!await isValidRecipient(session.product, text)) {
      return send(env, chatId, "❌ شناسه یا آدرس گیرنده معتبر نیست. آن را دقیق و بدون فاصله ارسال کنید.",
        recipientKeyboard(session.product));
    }
    return saveQuoteAndShow(
      env, chatId, userId, session.product, session.quantity, text,
      null, session.product === "stars" ? session.quoted_amount : null,
      session.product === "stars" ? session.quote_expires_at : null
    );
  }

  if (session && session.state === "confirm") {
    return send(env, chatId,
      "برای ثبت سفارش از دکمه «تأیید و ثبت سفارش» استفاده کنید؛ یا به منو برگردید.",
      keyboard([
        [{ text: "تأیید و ثبت سفارش", callback_data: "confirm", style: "success" }],
        [{ text: "بازگشت به منو", callback_data: "menu", style: "danger" }]
      ]));
  }

  if (text.startsWith("/")) {
    return send(env, chatId, "دستور شناخته نشد. از /start برای نمایش منوی اصلی استفاده کنید.",
      menuKeyboard());
  }

  return send(env, chatId, "برای انتخاب محصول یا پیگیری سفارش از منوی اصلی استفاده کنید.",
    menuKeyboard());
}

async function onCallback(query, env) {
  if (!query || !query.id) return;
  try {
    await telegram(env, "answerCallbackQuery", { callback_query_id: query.id });
  } catch (error) {
    console.error("Could not acknowledge callback query");
  }

  const userId = query.from ? String(query.from.id) : "";
  const chatId = query.message && query.message.chat ? query.message.chat.id : null;
  const data = String(query.data || "");
  if (!userId || chatId === null) return;
  if (query.message.chat.type && query.message.chat.type !== "private") return;
  if (query.message && query.message.message_id && query.message.text) {
    await env.DB.prepare(
      "INSERT INTO ui_messages(user_id,message_id,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) " +
      "ON CONFLICT(user_id) DO UPDATE SET message_id=excluded.message_id, updated_at=CURRENT_TIMESTAMP"
    ).bind(userId, query.message.message_id).run();
  }

  if (data === "prices") {
    return showPrices(env, chatId);
  }

  if (data === "menu") {
    await clearSession(env, userId);
    return showMenu(env, chatId);
  }

  if (data === "cancel") {
    await clearSession(env, userId);
    return showMenu(env, chatId);
  }

  if (data === "track") {
    await clearSession(env, userId);
    return sendMyOrders(env, chatId, userId);
  }

  if (data === "drop") {
    return send(env, chatId,
      "⚠️ فقط در صورتی سفارش را لغو کن که مبلغ آن را واریز نکرده‌ای. اگر پرداخت کرده‌ای، لغو نکن و رسید را ارسال کن.",
      confirmCancelOrderKeyboard());
  }

  if (data === "drop:confirm") {
    const pending = await env.DB.prepare(
      "SELECT code FROM orders WHERE user_id=? AND status='awaiting_receipt' ORDER BY created_at DESC LIMIT 1"
    ).bind(userId).first();
    if (!pending) {
      await clearSession(env, userId);
      return send(env, chatId, "سفارش پرداخت‌نشده‌ای برای لغو وجود ندارد.", menuKeyboard());
    }
    const result = await env.DB.prepare(
      "UPDATE orders SET status='cancelled' WHERE code=? AND user_id=? AND status='awaiting_receipt'"
    ).bind(pending.code, userId).run();
    await clearSession(env, userId);
    return send(env, chatId,
      result.meta && result.meta.changes === 1 ? "✅ سفارش لغو شد." : "لغو سفارش انجام نشد؛ دوباره بررسی کن.",
      menuKeyboard());
  }

  if (data === "buy:stars" || data === "buy:ton" || data === "buy:trx") {
    return startPurchase(env, chatId, userId, data.split(":")[1]);
  }

  if (data.startsWith("stars:pack:")) {
    const count = Number(data.split(":")[2]);
    if (![50, 100, 500].includes(count)) {
      return send(env, chatId, "بسته استارز معتبر نیست.", menuKeyboard());
    }
    const session = await getSession(env, userId);
    if (!session || session.state !== "stars_pack" || session.product !== "stars") {
      return send(env, chatId, "این انتخاب منقضی شده است. خرید استارز را دوباره شروع کنید.", menuKeyboard());
    }
    if (!session.quote_expires_at || new Date(session.quote_expires_at).getTime() <= Date.now() ||
        !/^\d+$/.test(String(session.quoted_amount || ""))) {
      return showStarsPackages(env, chatId, userId,
        "⏰ مهلت قیمت‌های قبلی تمام شد؛ قیمت‌های تازه را انتخاب کنید.");
    }
    await env.DB.prepare(
      "UPDATE sessions SET state='recipient',quantity=?,recipient=NULL,updated_at=CURRENT_TIMESTAMP " +
      "WHERE user_id=?"
    ).bind(count * 4, userId).run();
    return send(env, chatId,
      progressBar(2) + "\nآیدی عددی یا نام کاربری تلگرامِ گیرنده استارز را ارسال کنید؛ یا دکمه «برای خودم» را بزنید.",
      recipientKeyboard("stars"));
  }

  if (data === "stars:custom") {
    const session = await getSession(env, userId);
    if (!session || session.state !== "stars_pack") {
      return send(env, chatId, "این انتخاب منقضی شده است. خرید استارز را دوباره شروع کنید.", menuKeyboard());
    }
    if (!session.quote_expires_at || new Date(session.quote_expires_at).getTime() <= Date.now() ||
        !/^\d+$/.test(String(session.quoted_amount || ""))) {
      return showStarsPackages(env, chatId, userId,
        "⏰ مهلت قیمت‌های قبلی تمام شد؛ قیمت‌های تازه را انتخاب کنید.");
    }
    await env.DB.prepare(
      "UPDATE sessions SET state='quantity',quantity=NULL,recipient=NULL,updated_at=CURRENT_TIMESTAMP WHERE user_id=?"
    ).bind(userId).run();
    return send(env, chatId,
      progressBar(1) + "\nتعداد دلخواه استارز را به‌صورت عدد کامل بین 1 تا 10000 وارد کنید.",
      navigationKeyboard());
  }

  if (data === "recipient:me") {
    const session = await getSession(env, userId);
    if (!session || session.state !== "recipient" || session.product !== "stars") {
      return send(env, chatId, "این مرحله خرید منقضی شده است. دوباره از منو شروع کنید.", menuKeyboard());
    }
    const selfId = String(userId);
    return saveQuoteAndShow(
      env, chatId, userId, "stars", session.quantity, selfId,
      "👤 گیرنده، حساب تلگرام خودتان ثبت شد.", session.quoted_amount, session.quote_expires_at
    );
  }

  if (data === "repeat:last") {
    return repeatLastOrder(env, chatId, userId);
  }

  if (data === "confirm") {
    const session = await getSession(env, userId);
    if (session && session.state === "processing") {
      const existingOrder = await env.DB.prepare(
        "SELECT product,COALESCE(quantity_quarters, quantity * 4) AS quantity_quarters,amount,quote_expires_at " +
        "FROM orders WHERE user_id=? AND status='awaiting_receipt' ORDER BY created_at DESC LIMIT 1"
      ).bind(userId).first();
      if (existingOrder) {
        const paymentDetails = await getSetting(env, "payment_details");
        const response = await send(env, chatId,
          paymentInstructions(existingOrder.product, existingOrder.quantity_quarters, existingOrder.amount, paymentDetails, existingOrder.quote_expires_at),
          openOrderKeyboard());
        await clearSession(env, userId);
        return response;
      }
    }
    if (!session || session.state !== "confirm" ||
        !session.product || !session.quantity || !session.recipient) {
      return send(env, chatId,
        "اطلاعات سفارش ناقص یا منقضی شده است. از منوی اصلی دوباره شروع کنید.",
        menuKeyboard());
    }

    const pending = await env.DB.prepare(
      "SELECT code FROM orders WHERE user_id=? AND status IN ('awaiting_receipt','pending_review','paid') LIMIT 1"
    ).bind(userId).first();
    if (pending) {
      return send(env, chatId,
        "شما یک سفارش باز دارید. ابتدا وضعیت همان سفارش را پیگیری کنید.",
        menuKeyboard());
    }

    const paymentDetails = await getSetting(env, "payment_details");
    if (!paymentDetails || paymentDetails.trim() === "اطلاعات پرداخت را مدیر تنظیم کند.") {
      return send(env, chatId,
        "اطلاعات پرداخت هنوز توسط مدیر تنظیم نشده است. ثبت سفارش فعلاً امکان‌پذیر نیست.",
        menuKeyboard());
    }

    const quoteExpiry = new Date(session.quote_expires_at || "").getTime();
    if (!/^\d+$/.test(String(session.quoted_amount || "")) ||
        !Number.isFinite(quoteExpiry) || quoteExpiry <= Date.now()) {
      return saveQuoteAndShow(
        env, chatId, userId, session.product, session.quantity, session.recipient,
        "⏰ مهلت قیمت قبلی تمام شد؛ مبلغ با قیمت فعلی محاسبه شد. لطفاً دوباره بررسی و تأیید کنید."
      );
    }
    // The quoted amount remains fixed until the displayed 15-minute deadline.

    const claim = await env.DB.prepare(
      "UPDATE sessions SET state='processing', updated_at=CURRENT_TIMESTAMP " +
      "WHERE user_id=? AND state='confirm'"
    ).bind(userId).run();
    if (!claim.meta || claim.meta.changes !== 1) {
      return send(env, chatId,
        "درخواست ثبت این سفارش قبلاً دریافت شده است. کمی صبر کنید.",
        menuKeyboard());
    }

    const amount = String(session.quoted_amount);
    let orderCode = null;
    try {
      for (let attempt = 0; attempt < 12; attempt++) {
        const candidate = await makeOrderCode();
        try {
          await env.DB.prepare(
            "INSERT INTO orders(code,user_id,product,quantity,quantity_quarters,recipient,amount,status,quote_expires_at,created_at) " +
            "VALUES(?,?,?,?,?,?,?, 'awaiting_receipt',?,CURRENT_TIMESTAMP)"
          ).bind(candidate, userId, session.product, Math.ceil(session.quantity / 4), session.quantity,
            session.recipient, amount, session.quote_expires_at).run();
          orderCode = candidate;
          break;
        } catch (error) {
          // Retry only for the extremely unlikely unique-code collision.
          if (!String(error && error.message || "").toLowerCase().includes("unique")) throw error;
        }
      }
    } catch (error) {
      await env.DB.prepare(
        "UPDATE sessions SET state='confirm', updated_at=CURRENT_TIMESTAMP " +
        "WHERE user_id=? AND state='processing'"
      ).bind(userId).run();
      throw error;
    }

    if (!orderCode) {
      await env.DB.prepare(
        "UPDATE sessions SET state='confirm', updated_at=CURRENT_TIMESTAMP " +
        "WHERE user_id=? AND state='processing'"
      ).bind(userId).run();
      return send(env, chatId,
        "فعلاً ساخت کد سفارش ممکن نشد. یک بار دیگر تأیید را بزنید.",
        menuKeyboard());
    }

    const response = await send(env, chatId,
      paymentInstructions(session.product, session.quantity, amount, paymentDetails, session.quote_expires_at),
      openOrderKeyboard());
    await clearSession(env, userId);
    return response;
  }

  if (data === "admin:settings") {
    if (!isAdmin(userId, env)) return send(env, chatId, "دسترسی مدیریت ندارید.");
    return send(env, chatId,
      "بخش تنظیمات:\nقیمت هر واحد و اطلاعات پرداخت را انتخاب کنید.",
      keyboard([
        [{ text: "قیمت استارز", callback_data: "admin:setstars", style: "success" }],
        [{ text: "قیمت TON", callback_data: "admin:setton", style: "success" }],
        [{ text: "قیمت ترون TRX", callback_data: "admin:settrx", style: "success" }],
        [{ text: "اطلاعات پرداخت", callback_data: "admin:setpayment", style: "success" }],
        [{ text: "بازگشت به پنل مدیریت", callback_data: "admin:home", style: "danger" }]
      ]));
  }

  if (data === "admin:home") {
    if (!isAdmin(userId, env)) return send(env, chatId, "دسترسی مدیریت ندارید.");
    return send(env, chatId, "پنل مدیریت فروشگاه:", adminKeyboard());
  }

  if (data === "admin:setstars" || data === "admin:setton" || data === "admin:settrx" ||
      data === "admin:setpayment") {
    if (!isAdmin(userId, env)) return send(env, chatId, "دسترسی مدیریت ندارید.");
    if (data === "admin:setstars") {
      await setSession(env, userId, "admin_stars_price", null);
      return send(env, chatId,
        "قیمت هر واحد استارز را به تومان وارد کنید. نمونه: 12.5",
        navigationKeyboard());
    }
    if (data === "admin:setton") {
      await setSession(env, userId, "admin_ton_price", null);
      return send(env, chatId, "قیمت هر واحد TON را به تومان وارد کنید. نمونه: 85", navigationKeyboard());
    }
    if (data === "admin:settrx") {
      await setSession(env, userId, "admin_trx_price", null);
      return send(env, chatId, "قیمت هر واحد ترون TRX را به تومان وارد کنید. نمونه: 85", navigationKeyboard());
    }
    await setSession(env, userId, "admin_payment_details", null);
    return send(env, chatId,
      "اطلاعات پرداخت را ارسال کنید (حداکثر 1000 نویسه).",
      navigationKeyboard());
  }

  if (data === "admin:pending") {
    if (!isAdmin(userId, env)) return send(env, chatId, "دسترسی مدیریت ندارید.");
    const result = await env.DB.prepare(
      "SELECT code,product,user_id,receipt_file_id,COALESCE(quantity_quarters, quantity * 4) AS quantity_quarters,amount,status FROM orders " +
      "WHERE status='pending_review' ORDER BY created_at LIMIT 20"
    ).all();
    const rows = result.results || [];
    if (!rows.length) {
      return send(env, chatId, "سفارشی در انتظار بررسی نیست.", adminKeyboard());
    }
    for (const order of rows) {
      const caption = "کد: " + order.code + "\n" +
        "محصول: " + productTitle(order.product) + "\n" +
        "تعداد: " + formatQuantity(order.quantity_quarters) + "\n" +
        "مبلغ: " + order.amount + " تومان\nمشتری: " + order.user_id;
      const replyMarkup = keyboard([[
        { text: "تأیید پرداخت", callback_data: "approve:" + order.code, style: "success" },
        { text: "رد پرداخت", callback_data: "reject:" + order.code, style: "danger" }
      ]]);
      if (order.receipt_file_id) {
        try {
          await telegram(env, "sendPhoto", {
            chat_id: chatId, photo: order.receipt_file_id, caption, reply_markup: replyMarkup
          });
          continue;
        } catch (error) {
          console.error("Could not resend receipt photo from pending queue");
        }
      }
      await telegram(env, "sendMessage", {
        chat_id: chatId, text: caption, reply_markup: replyMarkup
      });
    }
    return;
  }

  if (data.startsWith("complete:")) {
    if (!isAdmin(userId, env)) return send(env, chatId, "دسترسی مدیریت ندارید.");
    const code = data.slice("complete:".length);
    if (!/^\d{10}$/.test(code)) return send(env, chatId, "کد سفارش معتبر نیست.");
    const updateResult = await env.DB.prepare(
      "UPDATE orders SET status='completed' WHERE code=? AND status='paid'"
    ).bind(code).run();
    if (!updateResult.meta || updateResult.meta.changes !== 1) {
      return send(env, chatId, "این سفارش در وضعیت قابل ارسال نیست یا قبلاً ارسال شده است.", adminKeyboard());
    }
    const order = await env.DB.prepare(
      "SELECT user_id FROM orders WHERE code=?"
    ).bind(code).first();
    if (order) {
      try {
        await forgetActiveMessage(env, order.user_id);
        await send(env, order.user_id,
          "🎉 خبر خوب! سفارش شما ارسال شد.\n\n" + trackingText("completed"),
          menuKeyboard());
      } catch (error) {
        console.error("Could not notify customer about completed order");
      }
    }
    return send(env, chatId, "🚀 ارسال سفارش " + code + " ثبت شد.", adminKeyboard());
  }

  if (data.startsWith("approve:") || data.startsWith("reject:")) {
    if (!isAdmin(userId, env)) return send(env, chatId, "دسترسی مدیریت ندارید.");
    const parts = data.split(":");
    const action = parts[0];
    const code = parts[1] || "";
    if (!/^\d{10}$/.test(code)) {
      return send(env, chatId, "کد سفارش معتبر نیست.");
    }
    const status = action === "approve" ? "paid" : "rejected";
    const updateResult = await env.DB.prepare(
      "UPDATE orders SET status=? WHERE code=? AND status='pending_review'"
    ).bind(status, code).run();

    if (!updateResult.meta || updateResult.meta.changes !== 1) {
      return send(env, chatId,
        "این سفارش وجود ندارد یا قبلاً بررسی شده است.",
        adminKeyboard());
    }

    const order = await env.DB.prepare(
      "SELECT user_id FROM orders WHERE code=?"
    ).bind(code).first();
    if (order) {
      try {
        // Do not overwrite the customer's active order/menu message with a status notification.
        await forgetActiveMessage(env, order.user_id);
        await send(env, order.user_id,
          "وضعیت سفارش شما: " + statusTitle(status) + "\n\n" + trackingText(status),
          menuKeyboard());
      } catch (error) {
        console.error("Could not notify customer about order status");
      }
    }
    if (status === "paid") {
      return send(env, chatId,
        "✅ پرداخت سفارش " + code + " تأیید شد. پس از انجام تحویل، دکمه ثبت ارسال را بزنید.",
        keyboard([
          [{ text: "🚀 ثبت ارسال سفارش", callback_data: "complete:" + code, style: "success" }],
          [{ text: "🏠 پنل مدیریت", callback_data: "admin:home", style: "danger" }]
        ]));
    }
    return send(env, chatId,
      "وضعیت سفارش " + code + " به‌روزرسانی شد: " + statusTitle(status) + ".",
      adminKeyboard());
  }
}

async function makeOrderCode() {
  // Uniform cryptographic sampling over the full 10-digit range.
  const range = 10000000000n;
  const space = 18446744073709551616n; // 2^64
  const limit = space - (space % range);
  while (true) {
    const words = new Uint32Array(2);
    crypto.getRandomValues(words);
    const value = (BigInt(words[0]) << 32n) | BigInt(words[1]);
    if (value < limit) {
      return String(value % range).padStart(CODE_LENGTH, "0");
    }
  }
}