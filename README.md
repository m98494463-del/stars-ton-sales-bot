# ربات فروش تلگرامی Stars و TON (Cloudflare Workers)

این پروژه یک نمونه اولیه webhook برای Telegram Bot API است؛ وب‌سایت لازم ندارد. برای اجرای شبانه‌روزی از Cloudflare Workers و D1 استفاده می‌کند.

## فایل‌ها
- `src/worker.js`: کد Worker
- `schema.sql`: ساخت جداول D1
- `wrangler.toml`: پیکربندی اولیه

## راه‌اندازی
1. یک Worker بسازید و محتوای `src/worker.js` را در آن قرار دهید یا این مخزن را به Workers متصل کنید.
2. یک D1 Database بسازید و `schema.sql` را در SQL Console اجرا کنید.
3. در Worker یک D1 binding با نام `DB` بسازید.
4. در Settings > Variables and Secrets این Secretها را تنظیم کنید: `BOT_TOKEN`, `WEBHOOK_SECRET`; و متغیر `ADMIN_IDS` با شناسه عددی مدیر (چند شناسه با کاما جدا شوند).
5. در جدول `settings` مقادیر `stars_price`, `ton_price`, `payment_details` را تنظیم کنید. قیمت‌ها قیمت هر واحد در واحد پول دلخواه شما هستند.
6. آدرس Worker را یادداشت کنید و webhook را با Telegram setWebhook ثبت کنید. مقدار `secret_token` باید دقیقاً برابر `WEBHOOK_SECRET` باشد:
   `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<WORKER>.workers.dev/&secret_token=<WEBHOOK_SECRET>`
   این URL را در مرورگر وارد نکنید مگر اینکه توکن را محرمانه نگه دارید؛ بهتر است از یک ابزار امن یا اسکریپت محلی استفاده کنید.
7. در تلگرام با ربات /start را بزنید.

## محدودیت‌ها و ایمنی
- این نسخه پرداخت را خودکار راستی‌آزمایی نمی‌کند؛ رسید برای مدیر ارسال می‌شود و مدیر دستی بررسی می‌کند.
- تحویل واقعی Stars یا TON به سرویس تأمین‌کننده/کیف پول و منطق تأیید امن جداگانه نیاز دارد؛ در این نسخه پیاده‌سازی نشده است.
- برای قیمت‌ها و اطلاعات پرداخت باید قبل از فروش تنظیمات معتبر وارد شود.
- مخزن را Private نگه دارید و هرگز توکن‌ها/کلیدها را commit نکنید.
- این نمونه اولیه پیش از استفاده واقعی نیازمند تست کامل، rate limiting، سیاست حریم خصوصی، مدیریت خطا و بازبینی امنیتی است.
