# s24nreader-proxy

نسخة من كود خادم الجلب الوسيط (Cloudflare Worker) لحفظ تاريخ التعديلات فقط.

- النشر يدوي من لوحة Cloudflare (حساب S24nreader، النطاق s24nreader.workers.dev)، ولا يُنشر هذا الملف تلقائياً.
- عند تعديل الكود في Cloudflare انسخه هنا أيضاً حتى تبقى النسختان متطابقتين.
- لا يحتوي على أسرار. الإعدادات (ALLOWED_ORIGINS، FEED_TTL، FEEDS_PER_RUN) وربط R2 باسم FEEDS تبقى في لوحة Cloudflare.
- المهمة المجدولة الحالية: كل دقيقة (`* * * * *`).
