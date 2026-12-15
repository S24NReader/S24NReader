/**
 * S24NReader — خادم الجلب الوسيط مع الجلب المشترك (Cloudflare Worker: s24nreader-proxy)
 * ------------------------------------------------------------
 *   GET /fetch?url=<الرابط>[&k=feed]
 * يعيد النص محوّلاً إلى UTF-8 مع ترويسات CORS.
 *
 * الجلب المشترك (يعمل حين يُربط مخزن R2 باسم FEEDS، وإلا يعمل الخادم كما كان):
 * - المرحلة الأولى: كل ما يُجلب يُحفظ في R2، فإن طلب مستخدم آخر الرابط نفسه خلال المدة
 *   (الخلاصات 5 دقائق، الصفحات 6 ساعات) أخذ النسخة المحفوظة ولم يُطلب الموقع مرة ثانية.
 *   وإن تعطّل الموقع تُعاد آخر نسخة محفوظة (حتى يوم) بدل الخطأ.
 * - المرحلة الثانية: مهمة مجدولة (Cron) تجدّد الخلاصات التي طلبها أحد في آخر 3 أيام قبل أن يطلبها أحد،
 *   والتطبيق يقرأ ملفاتها من رابط R2 العام مباشرة دون المرور بهذا الخادم.
 *   شكل الملف: f/<مفتاح>.json = { u: الرابط، f: الرابط النهائي، ct: نوع المحتوى، at: وقت الجلب، x: النص }
 *   المفتاح = أول 32 حرفاً من SHA-256 للرابط (يحسبه التطبيق بالطريقة نفسها).
 *   الخلاصة التي يرفضها موقعها (401/403) تُحذف من التجديد، والتطبيق يجلبها عبر Apps Script.
 *
 * ملاحظة: التخزين المؤقت السابق (caches.default) لا يعمل على نطاقات workers.dev، فاستُبدل بـ R2.
 *
 * المتغيرات (Settings → Variables and Secrets):
 *   ALLOWED_ORIGINS  النطاقات المسموح لها، مفصولة بفاصلة
 *   FEED_TTL         مدة صلاحية الخلاصة بالثواني (الافتراضي 300)
 *   FEEDS_PER_RUN    عدد الخلاصات التي تجدّدها كل دورة (الافتراضي 8 يناسب الخطة المجانية؛ 300 مع Workers Paid)
 * الربط (Settings → Bindings): R2 bucket باسم FEEDS
 * المهمة المجدولة (Settings → Trigger events → Cron): كل دقيقة، والتعبير في السطر التالي
 */
// Cron: * * * * *

const MAX_BYTES = 3 * 1024 * 1024;      // 3MB حد أقصى لحجم الاستجابة
const TIMEOUT_MS = 15000;               // مهلة الجلب
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_TTL = 6 * 3600;              // صفحات المقالات (النص الكامل، الصور، التواريخ)
const STALE_MAX = 24 * 3600;            // أقصى عمر لنسخة تُعاد حين يتعطل الموقع
const KEEP_DAYS = 3;                    // تتوقف المهمة عن تجديد خلاصة لم يطلبها أحد 3 أيام، ثم تُحذف
const SEEN_EVERY = 3600e3;              // يُحدَّث «آخر طلب» مرة في الساعة على الأكثر
const HEAD_EXTRA = 128 * 1024, HEAD_MAX = 512 * 1024; // &k=head: ما بعد </head> وحد أقصى

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = parseOrigins(env && env.ALLOWED_ORIGINS);
    const originOk = !allowed.length || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': allowed.length ? (originOk ? origin : allowed[0]) : '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Expose-Headers': 'X-Final-Url, X-Content-Type, X-Cache, X-Fetched-At',
      'Vary': 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, cors);
    if (!originOk) return json({ error: 'origin_not_allowed' }, 403, cors);

    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ ok: true, service: 's24-reader-proxy', shared: !!(env && env.FEEDS) }, 200, cors);
    }
    if (url.pathname !== '/fetch') return json({ error: 'not_found' }, 404, cors);

    const target = validateTarget(url.searchParams.get('url'));
    if (!target) return json({ error: 'invalid_url' }, 400, cors);
    const isFeed = url.searchParams.get('k') === 'feed';
    const isHead = url.searchParams.get('k') === 'head'; // رأس الصفحة فقط (التاريخ والصورة) بلا R2
    const bucket = !isHead && env && env.FEEDS;
    const key = bucket ? (isFeed ? 'f/' : 'p/') + await keyOf(target.href) + '.json' : '';
    const ttl = isFeed ? (Number(env.FEED_TTL) || 300) : PAGE_TTL;
    const now = Date.now();

    // 1) نسخة مشتركة حديثة؟
    let saved = null;
    if (bucket) {
      try {
        const o = await bucket.get(key);
        if (o) { saved = { meta: o.customMetadata || {}, body: await o.json() }; }
      } catch { saved = null; }
      if (saved && saved.body && now - (saved.body.at || 0) < ttl * 1000) {
        if (isFeed && now - Number(saved.meta.seen || 0) > SEEN_EVERY) ctx.waitUntil(store(bucket, key, saved.body, isFeed, now).catch(() => {}));
        return textResponse(saved.body, 'HIT', cors);
      }
    }

    // 2) جلب من الموقع
    let r;
    try { r = await fetchOrigin(target.href, isHead); }
    catch (e) {
      if (saved && saved.body && now - (saved.body.at || 0) < STALE_MAX * 1000) return textResponse(saved.body, 'STALE', cors);
      return json({ error: e.code || 'fetch_failed', status: e.status, type: e.type, detail: e.code ? undefined : String(e && e.message || e) }, e.http || 502, cors);
    }
    const body = { u: target.href, f: r.final, ct: r.ctype, at: now, x: r.text };
    if (bucket) ctx.waitUntil(store(bucket, key, body, isFeed, now).catch(() => {}));
    return textResponse(body, bucket ? 'MISS' : 'OFF', cors);
  },

  // المرحلة الثانية: تجديد الخلاصات المطلوبة قبل أن يطلبها أحد
  async scheduled(event, env, ctx) { ctx.waitUntil(refreshCycle(env).catch(e => console.log('cycle error', e && e.stack || e))); },
};

async function refreshCycle(env) {
  const bucket = env.FEEDS; if (!bucket) return { skipped: 'no_bucket' };
  const now = Date.now(), ttl = (Number(env.FEED_TTL) || 300) * 1000, perRun = Number(env.FEEDS_PER_RUN) || 8;
  const all = []; let cursor;
  do {
    const l = await bucket.list({ prefix: 'f/', include: ['customMetadata'], limit: 1000, cursor });
    for (const o of l.objects) all.push(o);
    cursor = l.truncated ? l.cursor : null;
  } while (cursor && all.length < 10000);
  const dead = [], due = [];
  for (const o of all) {
    const m = o.customMetadata || {}, seen = Number(m.seen || 0), at = Number(m.at || 0);
    if (now - seen > KEEP_DAYS * 864e5) dead.push(o.key);
    else if (m.u && now - at > ttl - 60e3) due.push({ key: o.key, u: m.u, at, seen });
  }
  due.sort((a, b) => a.at - b.at);
  const pick = due.slice(0, perRun);
  let ok = 0, fail = 0;
  for (let i = 0; i < pick.length; i += 6) {
    await Promise.all(pick.slice(i, i + 6).map(async x => {
      try {
        const r = await fetchOrigin(x.u);
        await bucket.put(x.key, JSON.stringify({ u: x.u, f: r.final, ct: r.ctype, at: Date.now(), x: r.text }), meta(x.u, true, x.seen, Date.now()));
        ok++;
      } catch (e) { fail++; if ([401, 403].includes(e.status)) dead.push(x.key); }
    }));
  }
  if (dead.length) await bucket.delete(dead.slice(0, 1000));
  return { total: all.length, due: due.length, refreshed: ok, failed: fail, deleted: Math.min(dead.length, 1000) };
}

/* ---------- أدوات ---------- */
async function fetchOrigin(href, head) {
  let upstream;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    upstream = await fetch(href, {
      headers: {
        'User-Agent': UA,
        'Accept': 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5',
        'Accept-Language': 'ar,en;q=0.8',
      },
      redirect: 'follow',
      signal: ctrl.signal,
    });
  } finally { clearTimeout(timer); }
  if (!upstream.ok) { console.log('upstream', upstream.status, new URL(href).hostname, head ? 'head' : ''); throw err('upstream_status', 502, { status: upstream.status }); }
  const ctype = upstream.headers.get('Content-Type') || '';
  if (!/xml|html|rss|atom|json|text/i.test(ctype) && ctype) throw err('unsupported_type', 415, { type: ctype });
  const bytes = await readLimited(upstream.body, MAX_BYTES, head);
  if (!bytes) throw err('too_large', 413);
  return { text: decode(bytes, ctype), ctype, final: upstream.url || href };
}
const err = (code, http, extra = {}) => Object.assign(new Error(code), { code, http, ...extra });
const meta = (u, isFeed, seen, at) => ({ httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'public, max-age=60' }, customMetadata: { u: u.slice(0, 1500), kind: isFeed ? 'feed' : 'page', seen: String(seen), at: String(at) } });
async function store(bucket, key, body, isFeed, now) {
  await bucket.put(key, JSON.stringify(body), meta(body.u, isFeed, now, body.at));
}
function textResponse(body, state, cors) {
  return new Response(body.x, {
    status: 200,
    headers: {
      ...cors,
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type': body.ct || '',
      'X-Final-Url': body.f || body.u,
      'X-Cache': state,
      'X-Fetched-At': String(body.at || ''),
      'Cache-Control': 'no-store',
    },
  });
}
async function keyOf(u) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(u));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

function parseOrigins(v) {
  return String(v || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// يمنع الروابط غير http/https والعناوين الداخلية والمنافذ غير المعتادة
function validateTarget(raw) {
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (u.username || u.password) return null;
  if (u.port && !['80', '443', '8080', '8443'].includes(u.port)) return null;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224) return null;
  }
  if (h.includes(':')) return null; // IPv6 حرفي
  return u;
}

async function readLimited(stream, max, head) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0, headAt = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (head) {
      chunks.push(value); total += value.byteLength;
      if (headAt < 0 && /<\/head[\s>]/i.test(new TextDecoder('latin1').decode(value))) headAt = total;
      if ((headAt >= 0 && total - headAt > HEAD_EXTRA) || total > HEAD_MAX) { try { reader.cancel(); } catch {} break; }
      continue;
    }
    total += value.byteLength;


    if (total > max) { try { reader.cancel(); } catch {} return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

// يكتشف الترميز من الترويسة أو من إعلان XML أو وسم meta ثم يحوّل إلى UTF-8
function decode(bytes, ctype) {
  let charset = (/charset=["']?([\w-]+)/i.exec(ctype) || [])[1];
  if (!charset) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
    charset = (/<\?xml[^>]*encoding=["']([\w-]+)/i.exec(head) || [])[1] ||
              (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
  }
  charset = (charset || 'utf-8').toLowerCase();
  try { return new TextDecoder(charset).decode(bytes); }
  catch { return new TextDecoder('utf-8').decode(bytes); }
}
