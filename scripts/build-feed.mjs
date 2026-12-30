import fs from 'node:fs/promises';
import path from 'node:path';

const SITE_URL = (process.env.SITE_URL || 'https://www.furnituresultan.com').replace(/\/+$/, '');
const OUT_DIR = process.env.FEED_OUT_DIR || 'docs';
const CACHE_FILE = process.env.FEED_CACHE_FILE || '.cache/feed-pages.json';
const DEFAULT_BRAND = 'Sultan Klasik Furniture';

const INITIAL_CONCURRENCY = Math.max(1, Number(process.env.FEED_CONCURRENCY || 10));
const MAX_CONCURRENCY = Math.max(INITIAL_CONCURRENCY, Number(process.env.FEED_MAX_CONCURRENCY || 18));
const BASE_DELAY_MS = Math.max(0, Number(process.env.FEED_DELAY_MS || 60));
const MAX_RETRIES = Math.max(1, Number(process.env.FEED_MAX_RETRIES || 6));
const FORCE_REFRESH = process.env.FEED_FORCE_REFRESH === '1';

// Harga fallback (0 = skip item tanpa harga agar valid di Google Merchant Center)
const FALLBACK_PRICE_IDR = Math.max(0, Number(process.env.FEED_FALLBACK_PRICE_IDR || 0));
const SHIPPING_PRICE_IDR = Math.max(0, Number(process.env.FEED_SHIPPING_PRICE_IDR || 0));
const ALLOW_NO_PRICE = process.env.FEED_ALLOW_NO_PRICE === '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function stripHtml(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function toHdImage(url = '') {
  if (!url) return '';
  let u = String(url).trim();
  if (u.startsWith('http://')) u = 'https://' + u.slice(7);
  if (/googleusercontent|bp\.blogspot/.test(u)) {
    u = u
      .replace(/=(s|w)\d+[^&]*/i, '=w1200-rw')
      .replace(/\/(s\d+|w\d+(?:-h\d+)?[^/]*?)(-rw)?\//i, '/w1200-rw/');
  }
  return u;
}

function isValidImageUrl(url = '') {
  return /^https:\/\/[^\s"'<>]+$/i.test(url) && !/data:image|blank\.gif|spacer|pixel/i.test(url);
}

function normalizeIsoDate(raw = '') {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return '';
}

function detectMaterial(text = '') {
  const t = text.toLowerCase();
  const found = [];
  if (/\b(suar|trembesi)\b/.test(t)) found.push('Suar Trembesi Solid');
  if (/\bjati\b/.test(t)) found.push('Kayu Jati Perhutani');
  if (/\bmahoni\b/.test(t)) found.push('Kayu Mahoni Oven');
  return found.length ? found.join(' / ') : 'Kayu Jati, Mahoni & Suar Trembesi';
}

// Ambil seluruh URL postingan produk di semua tanggal & kategori
function isTargetPostUrl(url = '') {
  if (!url.startsWith(SITE_URL + '/')) return false;
  if (/\/p\/|\/search\/|\?q=|\/feeds\//.test(url)) return false;
  return /\.html$/i.test(url);
}

class AdaptiveLimiter {
  constructor(initial, max) {
    this.limit = initial;
    this.max = max;
    this.active = 0;
    this.queue = [];
    this.streakOk = 0;
    this.cooldownUntil = 0;
  }

  async acquire() {
    const now = Date.now();
    if (now < this.cooldownUntil) {
      await sleep(this.cooldownUntil - now);
    }
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active++;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    while (this.active < this.limit && this.queue.length > 0) {
      const next = this.queue.shift();
      next();
    }
  }

  recordSuccess() {
    this.streakOk++;
    if (this.streakOk >= 50 && this.limit < this.max) {
      this.limit++;
      this.streakOk = 0;
    }
  }

  recordThrottle(retryAfterSec = 0) {
    this.streakOk = 0;
    this.limit = Math.max(1, Math.floor(this.limit / 2));
    const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : 3000;
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.min(waitMs, 25000));
  }
}

async function fetchText(url, limiter, { retries = MAX_RETRIES, timeoutMs = 15000 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    await limiter.acquire();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': `Mozilla/5.0 (compatible; SultanFeedBot/2.4; +${SITE_URL}/)`,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      clearTimeout(timer);
      limiter.release();

      if (res.ok) {
        limiter.recordSuccess();
        return await res.text();
      }

      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        const ra = Number(res.headers.get('retry-after'));
        limiter.recordThrottle(Number.isFinite(ra) ? ra : 0);
        const waitMs = (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 800 * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
        if (attempt < retries) {
          await sleep(Math.min(waitMs, 30000));
          continue;
        }
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      limiter.release();
      if (attempt === retries) throw err;
      await sleep(Math.min(800 * Math.pow(2, attempt) + Math.floor(Math.random() * 400), 30000));
    }
  }
}

function extractSitemapEntries(xml = '') {
  const entries = [];
  const urlBlockRe = /<url>([\s\S]*?)<\/url>/gi;
  let m;
  while ((m = urlBlockRe.exec(xml)) !== null) {
    const block = m[1];
    const loc = (block.match(/<loc>\s*([^<]+?)\s*<\/loc>/i) || [])[1]?.trim() || '';
    const lastmod = (block.match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/i) || [])[1]?.trim() || '';
    if (loc) entries.push({ loc, lastmod: normalizeIsoDate(lastmod) });
  }
  return entries;
}

function extractLocs(xml = '') {
  const out = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1].trim());
  return out;
}

async function collectSitemapEntries(limiter) {
  const rootSitemap = `${SITE_URL}/sitemap.xml`;
  const seenSitemaps = new Set([rootSitemap]);
  const map = new Map();

  try {
    const xml = await fetchText(rootSitemap, limiter, { retries: 4 });
    const locs = extractLocs(xml);
    const subSitemaps = locs.filter((loc) => /sitemap\.xml\?page=\d+|sitemap-\d+\.xml/i.test(loc));

    if (subSitemaps.length > 0) {
      await Promise.all(
        subSitemaps.map(async (subUrl) => {
          if (seenSitemaps.has(subUrl)) return;
          seenSitemaps.add(subUrl);
          try {
            const subXml = await fetchText(subUrl, limiter, { retries: 4 });
            for (const entry of extractSitemapEntries(subXml)) {
              if (isTargetPostUrl(entry.loc)) map.set(entry.loc, entry.lastmod);
            }
          } catch (err) {
            console.warn(`[WARN] Gagal ambil sub-sitemap ${subUrl}: ${err.message}`);
          }
        })
      );
    } else {
      for (const entry of extractSitemapEntries(xml)) {
        if (isTargetPostUrl(entry.loc)) map.set(entry.loc, entry.lastmod);
      }
    }
  } catch (err) {
    console.warn(`[WARN] Gagal ambil sitemap utama ${rootSitemap}: ${err.message}`);
  }

  console.log(`[SITEMAP] Ditemukan ${map.size} URL produk unik dari seluruh sitemap`);
  return Array.from(map.entries()).map(([url, lastmod]) => ({ url, lastmod }));
}

function enrichFromHtml(baseItem, html, url) {
  const item = { ...baseItem, link: url };
  const ldBlocks = Array.from(html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);

  let product = null;
  for (const block of ldBlocks) {
    try {
      const parsed = JSON.parse(block);
      const graph = Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed];
      product = graph.find((n) => n && n['@type'] === 'Product') || null;
      if (product) break;
    } catch {}
  }

  const ogTitle = (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const ogDesc = (html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const ogImg = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';

  if (product?.name) item.title = stripHtml(product.name);
  else if (!item.title && ogTitle) item.title = stripHtml(ogTitle);

  if (product?.sku) item.id = String(product.sku).slice(0, 50);
  else if (!item.id) item.id = url.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-48);

  const ldDesc = stripHtml(product?.description || '');
  const metaDesc = stripHtml(ogDesc);
  if (ldDesc.length > (item.description || '').length) item.description = ldDesc;
  else if (!item.description && metaDesc) item.description = metaDesc;

  const ldImgs = Array.isArray(product?.image) ? product.image : product?.image ? [product.image] : [];
  const mergedImgs = Array.from(
    new Set([...ldImgs, toHdImage(ogImg), ...(item.images || [])].map(toHdImage).filter(isValidImageUrl))
  ).slice(0, 10);
  item.images = mergedImgs;

  const offer = product?.offers ? (Array.isArray(product.offers) ? product.offers[0] : product.offers) : null;
  if (offer?.price) {
    const p = Number(String(offer.price).replace(/[^\d]/g, ''));
    if (p > 0) item.priceIdr = p;
  }

  const availRaw = String(offer?.availability || '').toLowerCase();
  if (availRaw.includes('instock')) item.availability = 'in stock';
  else if (availRaw.includes('outofstock')) item.availability = 'out of stock';
  else item.availability = 'preorder';

  const dateFromLd = normalizeIsoDate(
    offer?.availabilityStarts || offer?.availabilityDate || offer?.availability_date || product?.availabilityStarts || ''
  );
  if (dateFromLd) item.availabilityDate = dateFromLd;

  // Ekstrak label/kategori dari link /search/label/... di HTML Blogger
  const labelMatches = Array.from(
    html.matchAll(/href=["'][^"']*\/search\/label\/([^"'?#]+)/gi)
  ).map((m) => {
    try {
      return decodeURIComponent(m[1]).replace(/\+/g, ' ').trim();
    } catch {
      return m[1].trim();
    }
  });
  if (labelMatches.length > 0) {
    item.labels = Array.from(new Set(labelMatches)).slice(0, 5);
  }

  item.material = detectMaterial(`${item.title} ${(item.labels || []).join(' ')} ${item.description}`);
  return item;
}

function finalizeMerchantItem(raw, fallbackDate) {
  const title = stripHtml(raw.title || '').slice(0, 150);
  const image = (raw.images || []).find(isValidImageUrl) || '';
  if (!title || !image) return { item: null, reason: 'no_image_or_title' };

  const priceIdr = Number(raw.priceIdr || 0) > 0 ? Number(raw.priceIdr) : FALLBACK_PRICE_IDR;
  if (!ALLOW_NO_PRICE && priceIdr <= 0) {
    return { item: null, reason: 'no_price' };
  }

  const seoTail = ' Diproduksi oleh Sultan Klasik Furniture Jepara — spesialis furniture klasik mewah, suar, trembesi solid, kayu jati, dan mahoni pilihan sejak 2004.';
  let desc = stripHtml(raw.description || title);
  if (!/klasik/i.test(desc) || !/suar/i.test(desc) || !/trembesi/i.test(desc) || !/jati/i.test(desc) || !/mahoni/i.test(desc)) {
    desc = `${desc}${seoTail}`.trim();
  }
  desc = desc.slice(0, 4800);

  const availability = ['in stock', 'out of stock', 'preorder', 'backorder'].includes(raw.availability)
    ? raw.availability
    : 'preorder';

  const availabilityDate = normalizeIsoDate(raw.availabilityDate) || normalizeIsoDate(raw.lastmod) || fallbackDate;
  const productType = (raw.labels && raw.labels.length)
    ? `Furniture Jepara > ${raw.labels.slice(0, 3).join(' > ')}`
    : 'Furniture Jepara > Klasik, Suar, Trembesi, Jati & Mahoni';

  return {
    item: {
      id: String(raw.id || raw.link).slice(0, 50),
      title,
      description: desc,
      link: raw.link,
      image_link: image,
      additional_image_link: (raw.images || []).filter((u) => u !== image && isValidImageUrl(u)).slice(0, 9),
      availability,
      availability_date: availability === 'preorder' || availability === 'backorder' ? availabilityDate : '',
      price: priceIdr > 0 ? `${priceIdr} IDR` : '',
      condition: 'new',
      brand: DEFAULT_BRAND,
      identifier_exists: 'no',
      google_product_category: '636',
      product_type: productType,
      material: raw.material || detectMaterial(`${title} ${desc}`)
    },
    reason: null
  };
}

function buildFeedXml(items) {
  const xmlItems = items.map((it) => {
    const extra = it.additional_image_link
      .map((u) => `      <g:additional_image_link>${escapeXml(u)}</g:additional_image_link>`)
      .join('\n');
    const shippingBlock = SHIPPING_PRICE_IDR > 0
      ? `      <g:shipping><g:country>ID</g:country><g:price>${SHIPPING_PRICE_IDR} IDR</g:price></g:shipping>`
      : '';
    return [
      '    <item>',
      `      <g:id>${escapeXml(it.id)}</g:id>`,
      `      <g:title>${escapeXml(it.title)}</g:title>`,
      `      <g:description>${escapeXml(it.description)}</g:description>`,
      `      <g:link>${escapeXml(it.link)}</g:link>`,
      `      <g:image_link>${escapeXml(it.image_link)}</g:image_link>`,
      extra,
      `      <g:availability>${escapeXml(it.availability)}</g:availability>`,
      it.availability_date ? `      <g:availability_date>${escapeXml(it.availability_date)}</g:availability_date>` : '',
      it.price ? `      <g:price>${escapeXml(it.price)}</g:price>` : '',
      `      <g:condition>${escapeXml(it.condition)}</g:condition>`,
      `      <g:brand>${escapeXml(it.brand)}</g:brand>`,
      `      <g:identifier_exists>${escapeXml(it.identifier_exists)}</g:identifier_exists>`,
      `      <g:google_product_category>${escapeXml(it.google_product_category)}</g:google_product_category>`,
      `      <g:product_type>${escapeXml(it.product_type)}</g:product_type>`,
      `      <g:material>${escapeXml(it.material)}</g:material>`,
      shippingBlock,
      '    </item>'
    ].filter(Boolean).join('\n');
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>${escapeXml(DEFAULT_BRAND)} — Merchant Center Feed</title>
    <link>${escapeXml(SITE_URL)}</link>
    <description>Katalog lengkap furniture klasik, suar, trembesi, kayu jati, dan mahoni Jepara.</description>
${xmlItems}
  </channel>
</rss>
`;
}

async function loadCache() {
  try {
    return JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveCache(cache) {
  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await fs.writeFile(CACHE_FILE, JSON.stringify(cache), 'utf8');
}

async function main() {
  const startedAt = Date.now();
  const limiter = new AdaptiveLimiter(INITIAL_CONCURRENCY, MAX_CONCURRENCY);
  const cache = await loadCache();

  const sitemapEntries = await collectSitemapEntries(limiter);
  console.log(`[INFO] Memproses ${sitemapEntries.length} URL produk (forceRefresh=${FORCE_REFRESH})`);

  let idx = 0;
  let fetched = 0;
  let cachedHit = 0;
  let skippedNoImg = 0;
  let skippedNoPrice = 0;
  const seenIds = new Set();
  const fallbackDate = new Date().toISOString().slice(0, 10);
  const finalItems = [];

  async function worker() {
    while (idx < sitemapEntries.length) {
      const i = idx++;
      const { url, lastmod } = sitemapEntries[i];
      const existing = cache[url];

      const isUpToDate = !FORCE_REFRESH && existing && existing.title && existing.images?.length > 0 && (!lastmod || existing.lastmod === lastmod);

      let record;
      if (isUpToDate) {
        record = existing;
        cachedHit++;
      } else {
        record = {
          id: url.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-48),
          link: url,
          lastmod,
          images: [],
          labels: [],
          availability: 'preorder',
          availabilityDate: lastmod
        };
        try {
          const html = await fetchText(url, limiter, { retries: MAX_RETRIES });
          record = enrichFromHtml(record, html, url);
          record.lastmod = lastmod;
          cache[url] = record;
          fetched++;
        } catch {
          if (existing) record = existing;
        }
      }

      const { item, reason } = finalizeMerchantItem(record, fallbackDate);
      if (item) {
        // Pastikan <g:id> selalu unik
        if (seenIds.has(item.id)) {
          item.id = `${item.id.slice(0, 42)}_${i}`;
        }
        seenIds.add(item.id);
        finalItems.push(item);
      } else if (reason === 'no_price') {
        skippedNoPrice++;
      } else {
        skippedNoImg++;
      }

      if ((i + 1) % 200 === 0) {
        console.log(`[PROGRESS] ${i + 1}/${sitemapEntries.length} (fetched=${fetched}, cache=${cachedHit}, concurrency=${limiter.limit})`);
      }
      if (!isUpToDate && BASE_DELAY_MS > 0) await sleep(BASE_DELAY_MS);
    }
  }

  await Promise.all(Array.from({ length: INITIAL_CONCURRENCY }, () => worker()));
  await saveCache(cache);
  await fs.mkdir(OUT_DIR, { recursive: true });

  const xml = buildFeedXml(finalItems);
  await fs.writeFile(path.join(OUT_DIR, 'feed.xml'), xml, 'utf8');

  const sec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  const report = {
    generated_at: new Date().toISOString(),
    site_url: SITE_URL,
    total_sitemap_urls: sitemapEntries.length,
    valid_items: finalItems.length,
    fetched,
    cache_hits: cachedHit,
    skipped_no_image_or_title: skippedNoImg,
    skipped_no_price: skippedNoPrice,
    duration_seconds: sec
  };
  await fs.writeFile(path.join(OUT_DIR, 'feed-report.json'), JSON.stringify(report, null, 2), 'utf8');

  console.log(`[DONE] ${finalItems.length} item valid di ${OUT_DIR}/feed.xml | fetched=${fetched} | cache=${cachedHit} | skip_no_img=${skippedNoImg} | skip_no_price=${skippedNoPrice} | durasi=${sec}s`);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
