export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET") return new Response("Stars/TON Telegram bot is running.");
    if (request.method !== "POST") return new Response("Method not allowed", {status:405});
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) return new Response("Unauthorized", {status:401});
    if (!env.DB || !env.BOT_TOKEN || !env.ADMIN_IDS) return new Response("Missing configuration", {status:500});
    try {
      const update = await request.json();
      if (update.callback_query) await onCallback(update.callback_query, env);
      else if (update.message) await onMessage(update.message, env);
      return new Response("ok");
    } catch (e) {
      console.error("Update processing failed", e);
      return new Response("ok");
    }
  }
};

const admins = env => env.ADMIN_IDS.split(",").map(x => x.trim()).filter(Boolean);
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)
  });
  const j = await r.json();
  if (!j.ok) console.error("Telegram API error", j);
  return j;
}
const send = (env, chat, text, reply_markup) => tg(env,"sendMessage",{chat_id:chat,text, ...(reply_markup?{reply_markup}:{})});
const kb = rows => ({inline_keyboard:rows});
async function setting(env,key,fallback) {
  const row=await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return row?.value ?? fallback;
}
async function onMessage(m,env) {
  const chat=m.chat.id, uid=String(m.from.id), text=(m.text||"").trim();
  if (text==="/start") return send(env,chat,"به فروشگاه خوش آمدید.\nمحصول موردنظر را انتخاب کنید:",kb([
    [{text:"خرید استارز ⭐",callback_data:"buy:stars"},{text:"خرید TON",callback_data:"buy:ton"}],
    [{text:"پیگیری سفارش",callback_data:"track"}]
  ]));
  if (text==="/myid") return send(env,chat,`شناسه تلگرام شما: ${uid}`);
  if (text==="/admin" && admins(env).includes(uid)) return send(env,chat,"پنل مدیریت",kb([
    [{text:"سفارش‌های در انتظار",callback_data:"admin:pending"}],
    [{text:"تنظیم قیمت‌ها",callback_data:"admin:prices"}]
  ]));
  const state=await env.DB.prepare("SELECT state,product,quantity FROM sessions WHERE user_id=?").bind(uid).first();
  if (state?.state==="quantity") {
    const qty=Number(text);
    if (!Number.isSafeInteger(qty)||qty<1||qty>1000000) return send(env,chat,"تعداد معتبر (عدد صحیح بین ۱ تا ۱۰۰۰۰۰۰) وارد کنید.");
    await env.DB.prepare("UPDATE sessions SET state='recipient',quantity=? WHERE user_id=?").bind(qty,uid).run();
    return send(env,chat,state.product==="stars"?"آیدی عددی یا نام کاربری گیرنده استارز را ارسال کنید.":"آدرس کیف پول TON گیرنده را ارسال کنید.");
  }
  if (state?.state==="recipient" && text.length>=4 && text.length<=120) {
    await env.DB.prepare("UPDATE sessions SET state='confirm',recipient=? WHERE user_id=?").bind(text,uid).run();
    return send(env,chat,"اطلاعات گیرنده ثبت شد. برای ادامه، سفارش را تأیید کنید.",kb([[{text:"تأیید سفارش",callback_data:"confirm"}],[{text:"لغو",callback_data:"cancel"}]]));
  }
  if (/^\d{10}$/.test(text)) {
    const order=await env.DB.prepare("SELECT product,quantity,status,amount FROM orders WHERE code=? AND user_id=?").bind(text,uid).first();
    return send(env,chat,order?`سفارش ${text}\nمحصول: ${order.product}\nتعداد: ${order.quantity}\nمبلغ: ${order.amount}\nوضعیت: ${order.status}`:"سفارشی با این کد برای حساب شما پیدا نشد.");
  }
  if (m.photo) {
    const order=await env.DB.prepare("SELECT code FROM orders WHERE user_id=? AND status='awaiting_receipt' ORDER BY created_at DESC LIMIT 1").bind(uid).first();
    if (!order) return send(env,chat,"سفارش منتظر رسیدی پیدا نشد. ابتدا سفارش ثبت کنید.");
    const file=m.photo[m.photo.length-1].file_id;
    await env.DB.prepare("UPDATE orders SET receipt_file_id=?,status='pending_review' WHERE code=?").bind(file,order.code).run();
    for (const id of admins(env)) await tg(env,"sendPhoto",{chat_id:id,photo:file,caption:`رسید سفارش ${order.code}`,reply_markup:kb([[{text:"تأیید پرداخت",callback_data:`approve:${order.code}`},{text:"رد پرداخت",callback_data:`reject:${order.code}`}]])});
    return send(env,chat,`رسید دریافت شد. پس از بررسی مدیر، وضعیت سفارش با کد ${order.code} به‌روزرسانی می‌شود.`);
  }
  if (text.startsWith("/")) return send(env,chat,"برای شروع /start را بزنید. برای پیگیری، کد ۱۰ رقمی سفارش را ارسال کنید.");
}
async function onCallback(q,env) {
  const chat=q.message.chat.id, uid=String(q.from.id), data=q.data||"";
  await tg(env,"answerCallbackQuery",{callback_query_id:q.id});
  if (data.startsWith("buy:")) {
    const product=data.split(":")[1];
    await env.DB.prepare("INSERT INTO sessions(user_id,state,product,updated_at) VALUES(?,'quantity',?,CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET state='quantity',product=excluded.product,quantity=NULL,recipient=NULL,updated_at=CURRENT_TIMESTAMP").bind(uid,product).run();
    return send(env,chat,"تعداد موردنظر را به عدد وارد کنید.");
  }
  if (data==="track") return send(env,chat,"کد پیگیری ۱۰ رقمی سفارش را ارسال کنید.");
  if (data==="cancel") { await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(uid).run(); return send(env,chat,"فرایند لغو شد."); }
  if (data==="confirm") {
    const s=await env.DB.prepare("SELECT product,quantity,recipient FROM sessions WHERE user_id=? AND state='confirm'").bind(uid).first();
    if (!s) return send(env,chat,"اطلاعات سفارش منقضی شده است. /start را بزنید.");
    let code; for(let i=0;i<8;i++){const n=String(crypto.getRandomValues(new Uint32Array(1))[0]%10000000000).padStart(10,"0");if(!await env.DB.prepare("SELECT code FROM orders WHERE code=?").bind(n).first()){code=n;break;}}
    if(!code) return send(env,chat,"ساخت کد سفارش ممکن نشد؛ دوباره تلاش کنید.");
    const unit=Number(await setting(env,s.product+"_price","0"));
    if (!Number.isFinite(unit)||unit<=0) return send(env,chat,"قیمت این محصول هنوز توسط مدیر تنظیم نشده است.");
    const amount=unit*s.quantity;
    await env.DB.prepare("INSERT INTO orders(code,user_id,product,quantity,recipient,amount,status,created_at) VALUES(?,?,?,?,?,?, 'awaiting_receipt',CURRENT_TIMESTAMP)").bind(code,uid,s.product,s.quantity,s.recipient,String(amount)).run();
    await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(uid).run();
    const card=await setting(env,"payment_details","اطلاعات پرداخت هنوز تنظیم نشده است.");
    return send(env,chat,`سفارش ثبت شد.\nکد پیگیری: ${code}\nمبلغ: ${amount}\nاطلاعات پرداخت: ${card}\nپس از پرداخت، تصویر رسید را همین‌جا ارسال کنید.`);
  }
  if (data.startsWith("admin:") && admins(env).includes(uid)) {
    if(data==="admin:prices") return send(env,chat,"قیمت‌ها از D1 جدول settings تنظیم می‌شوند: stars_price و ton_price. payment_details نیز اطلاعات کارت/پرداخت است.");
    const rows=await env.DB.prepare("SELECT code,product,quantity,amount,status FROM orders WHERE status='pending_review' ORDER BY created_at LIMIT 10").all();
    if(!rows.results.length) return send(env,chat,"سفارش در انتظار بررسی وجود ندارد.");
    for(const o of rows.results) await send(env,chat,`کد: ${o.code}\n${o.product} × ${o.quantity}\nمبلغ: ${o.amount}`,kb([[{text:"تأیید",callback_data:`approve:${o.code}`},{text:"رد",callback_data:`reject:${o.code}`}]]));
    return;
  }
  if ((data.startsWith("approve:")||data.startsWith("reject:")) && admins(env).includes(uid)) {
    const [action,code]=data.split(":");
    const status=action==="approve"?"paid":"rejected";
    const result=await env.DB.prepare("UPDATE orders SET status=? WHERE code=? AND status='pending_review'").bind(status,code).run();
    if(result.meta.changes) {
      const o=await env.DB.prepare("SELECT user_id FROM orders WHERE code=?").bind(code).first();
      await send(env,o.user_id,`وضعیت سفارش ${code}: ${status==="paid"?"پرداخت تأیید شد":"پرداخت رد شد"}.`);
      return send(env,chat,`سفارش ${code} به‌روزرسانی شد.`);
    }
    return send(env,chat,"این سفارش وجود ندارد یا قبلاً بررسی شده است.");
  }
}
