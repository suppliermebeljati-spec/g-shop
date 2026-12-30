import fs from 'node:fs/promises';
import path from 'node:path';

const SITE_URL = (process.env.SITE_URL || 'https://www.furnituresultan.com').replace(/\/+$/, '');
const OUT_DIR = process.env.FEED_OUT_DIR || 'docs';
const CACHE_FILE = process.env.FEED_CACHE_FILE || '.cache/feed-pages.json';
const DEFAULT_BRAND = 'Sultan Klasik Furniture';

// Konfigurasi kecepatan & batching ribuan produk
const MAX_HTML_PER_RUN = Math.max(0, Number(process.env.FEED_MAX_HTML || 1000));
const INITIAL_CONCURRENCY = Math.max(1, Number(process.env.FEED_CONCURRENCY || 10));
const MAX_CONCURRENCY = Math.max(INITIAL_CONCURRENCY, Number(process.env.FEED_MAX_CONCURRENCY || 16));
const BASE_DELAY_MS = Math.max(0, Number(process.env.FEED_DELAY_MS || 20));
const MAX_RETRIES = Math.max(0, Number(process.env.FEED_MAX_RETRIES || 2));
const TIMEOUT_MS = Math.max(2000, Number(process.env.FEED_TIMEOUT_MS || 8000));
const CACHE_SAVE_EVERY = Math.max(50, Number(process.env.FEED_CACHE_SAVE_EVERY || 100));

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

function extractPriceFromContent(rawHtml = '') {
  if (!rawHtml) return 0;
  const ldBlocks = Array.from(
    rawHtml.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
  ).map((m) => m[1]);
  for (const block of ldBlocks) {
    try {
      const parsed = JSON.parse(block);
      const graph = Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed];
      const product = graph.find((n) => n && n['@type'] === 'Product');
      const offer = product?.offers ? (Array.isArray(product.offers) ? product.offers[0] : product.offers) : null;
      if (offer?.price) {
        const p = Number(String(offer.price).replace(/[^\d]/g, ''));
        if (p >= 50000) return p;
      }
    } catch {}
  }
  const plain = stripHtml(rawHtml);
  const rpMatch = plain.match(/(?:Rp\.?|IDR)\s*([\d]{1,3}(?:[.,]\d{3})+|\d{6,})/i);
  if (rpMatch) {
    const num = Number(rpMatch[1].replace(/[^\d]/g, ''));
    if (num >= 50000) return num;
  }
  return 0;
}

function extractAvailabilityFromContent(rawHtml = '') {
  const s = String(rawHtml || '').toLowerCase();
  if (s.includes('instock') || s.includes('in stock') || s.includes('ready stock')) return 'in stock';
  if (s.includes('outofstock') || s.includes('out of stock') || s.includes('habis')) return 'out of stock';
  return 'preorder';
}

function extractLabelsFromHtml(html = '') {
  const matches = Array.from(
    html.matchAll(/href=["'][^"']*\/search\/label\/([^"'?#]+)/gi)
  ).map((m) => {
    try {
      return decodeURIComponent(m[1]).replace(/\+/g, ' ').trim();
    } catch {
      return m[1].trim();
    }
  });
  return matches.length > 0 ? Array.from(new Set(matches)).slice(0, 5) : [];
}

function isProductUrl(url = '') {
  if (!url.startsWith(SITE_URL + '/')) return false;
  if (/\/p\/|\/search\/|\?q=|\/feeds\//.test(url)) return false;
  return /\.html$/i.test(url);
}

class FastLimiter {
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
    if (this.streakOk >= 40 && this.limit < this.max) {
      this.limit++;
      this.streakOk = 0;
    }
  }

  recordThrottle() {
    this.streakOk = 0;
    this.limit = Math.max(2, Math.floor(this.limit * 0.7));
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + 2000);
  }
}

async function fetchText(url, limiter, { retries = MAX_RETRIES, timeoutMs = TIMEOUT_MS } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    await limiter.acquire();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': `Mozilla/5.0 (compatible; SultanFeedBot/6.0; +${SITE_URL}/)`,
          'Accept': 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8'
        }
      });
      clearTimeout(timer);
      limiter.release();

      if (res.ok) {
        limiter.recordSuccess();
        return await res.text();
      }

      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        limiter.recordThrottle();
        if (attempt < retries) {
          await sleep(500 * (attempt + 1));
          continue;
        }
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      limiter.release();
      if (attempt === retries) throw err;
      await sleep(400 * (attempt + 1));
    }
  }
}

// Tahap 1A: Tarik cepat via Blogger JSON Feed (max-results=500)
async function fetchBloggerFeedAll(limiter) {
  const map = new Map();
  const maxResults = 500;
  let startIndex = 1;

  while (true) {
    const endpoint = `${SITE_URL}/feeds/posts/default?alt=json&start-index=${startIndex}&max-results=${maxResults}`;
    try {
      const raw = await fetchText(endpoint, limiter, { retries: 2, timeoutMs: 12000 });
      const data = JSON.parse(raw);
      const entries = data?.feed?.entry || [];
      if (!entries.length) break;

      for (const e of entries) {
        const linkObj = (e.link || []).find((l) => l.rel === 'alternate');
        const link = linkObj?.href?.trim() || '';
        if (!link || !isProductUrl(link)) continue;

        const title = stripHtml(e.title?.$t || '');
        const contentHtml = e.content?.$t || e.summary?.$t || '';
        const bodyImgs = Array.from(contentHtml.matchAll(/<img[^>]+src=["']([^"']+)["']/gi))
          .map((m) => toHdImage(m[1]))
          .filter(isValidImageUrl);

        const thumb = e['media$thumbnail']?.url ? toHdImage(e['media$thumbnail'].url) : '';
        const images = Array.from(new Set([thumb, ...bodyImgs].filter(isValidImageUrl))).slice(0, 10);
        const pubDate = normalizeIsoDate(e.published?.$t || e.updated?.$t || '');
        const updDate = normalizeIsoDate(e.updated?.$t || e.published?.$t || '');
        const labels = (e.category || []).map((c) => c.term).filter(Boolean);
        const textDesc = stripHtml(contentHtml);
        const priceIdr = extractPriceFromContent(contentHtml);
        const availability = extractAvailabilityFromContent(contentHtml);

        map.set(link, {
          id: link.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-48),
          link,
          title,
          description: textDesc,
          images,
          labels,
          published: pubDate,
          lastmod: updDate,
          priceIdr,
          availability,
          availabilityDate: pubDate,
          material: detectMaterial(`${title} ${labels.join(' ')} ${textDesc}`)
        });
      }

      const total = Number(data?.feed?.openSearch$totalResults?.$t || 0);
      startIndex += entries.length;
      if (total && startIndex > total) break;
      if (entries.length < maxResults) break;
    } catch (err) {
      console.warn(`[WARN] Feed JSON stop di start-index=${startIndex}: ${err.message}`);
      break;
    }
  }

  console.log(`[FEED-JSON] Terambil ${map.size} produk dari Blogger API`);
  return map;
}

// Tahap 1B: Ambil semua URL dari sitemap.xml secara paralel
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
  const map = new Map();

  try {
    const xml = await fetchText(rootSitemap, limiter, { retries: 2, timeoutMs: 10000 });
    const locs = extractLocs(xml);
    const subSitemaps = locs.filter((loc) => /sitemap\.xml\?page=\d+|sitemap-\d+\.xml/i.test(loc));

    if (subSitemaps.length > 0) {
      await Promise.all(
        subSitemaps.map(async (subUrl) => {
          try {
            const subXml = await fetchText(subUrl, limiter, { retries: 2, timeoutMs: 10000 });
            for (const entry of extractSitemapEntries(subXml)) {
              if (isProductUrl(entry.loc)) map.set(entry.loc, entry.lastmod);
            }
          } catch {}
        })
      );
    } else {
      for (const entry of extractSitemapEntries(xml)) {
        if (isProductUrl(entry.loc)) map.set(entry.loc, entry.lastmod);
      }
    }
  } catch (err) {
    console.warn(`[WARN] Sitemap gagal: ${err.message}`);
  }

  console.log(`[SITEMAP] Ditemukan ${map.size} URL produk di sitemap.xml`);
  return map;
}

function enrichFromHtml(baseItem, html, url) {
  const item = { ...baseItem, link: url };
  const ldBlocks = Array.from(
    html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
  ).map((m) => m[1]);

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

  const ldDesc = stripHtml(product?.description || '');
  const metaDesc = stripHtml(ogDesc);
  if (ldDesc.length > (item.description || '').length) item.description = ldDesc;
  else if (!item.description && metaDesc) item.description = metaDesc;

  const ldImgs = Array.isArray(product?.image) ? product.image : product?.image ? [product.image] : [];
  item.images = Array.from(
    new Set([...ldImgs, toHdImage(ogImg), ...(item.images || [])].map(toHdImage).filter(isValidImageUrl))
  ).slice(0, 10);

  const offer = product?.offers ? (Array.isArray(product.offers) ? product.offers[0] : product.offers) : null;
  if (offer?.price) {
    const p = Number(String(offer.price).replace(/[^\d]/g, ''));
    if (p > 0) item.priceIdr = p;
  }

  const availRaw = String(offer?.availability || '').toLowerCase();
  if (availRaw.includes('instock')) item.availability = 'in stock';
  else if (availRaw.includes('outofstock')) item.availability = 'out of stock';
  else if (!item.availability) item.availability = 'preorder';

  const dateFromLd = normalizeIsoDate(
    offer?.availabilityStarts || offer?.availabilityDate || offer?.availability_date || product?.availabilityStarts || ''
  );
  if (dateFromLd) item.availabilityDate = dateFromLd;

  if (!item.labels?.length) item.labels = extractLabelsFromHtml(html);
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

  const availabilityDate = normalizeIsoDate(raw.availabilityDate) || normalizeIsoDate(raw.published) || normalizeIsoDate(raw.lastmod) || fallbackDate;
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
  const tmpFile = `${CACHE_FILE}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(cache), 'utf8');
  await fs.rename(tmpFile, CACHE_FILE);
}

async function main() {
  const startedAt = Date.now();
  const limiter = new FastLimiter(INITIAL_CONCURRENCY, MAX_CONCURRENCY);
  const cache = await loadCache();
  console.log(`[CACHE] Loaded ${Object.keys(cache).length} item dari ${CACHE_FILE}`);

  // 1. Ambil paralel dari Blogger JSON Feed & Sitemap
  const [feedMap, sitemapMap] = await Promise.all([
    fetchBloggerFeedAll(limiter),
    collectSitemapEntries(limiter)
  ]);

  // 2. Gabungkan SEMUA URL (JSON Feed + Sitemap + Cache) agar XML tidak pernah menyusut
  for (const [url, lastmod] of sitemapMap.entries()) {
    if (!feedMap.has(url)) {
      const cached = cache[url];
      feedMap.set(url, cached && cached.title ? cached : {
        id: url.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-48),
        link: url,
        title: '',
        description: '',
        images: [],
        labels: [],
        published: lastmod,
        lastmod,
        priceIdr: 0,
        availability: 'preorder',
        availabilityDate: lastmod,
        material: 'Kayu Jati, Mahoni & Suar Trembesi'
      });
    }
  }

  for (const [url, cached] of Object.entries(cache)) {
    if (!feedMap.has(url) && cached?.title) {
      feedMap.set(url, cached);
    }
  }

  const allUrls = Array.from(feedMap.keys());

  // 3. Pilih maksimal MAX_HTML_PER_RUN URL yang belum lengkap untuk di-fetch HTML
  const needHtml = [];
  let totalIncomplete = 0;

  for (const url of allUrls) {
    const item = feedMap.get(url);
    const cached = cache[url];

    if (cached && (!item.lastmod || cached.lastmod === item.lastmod)) {
      if (!item.title && cached.title) item.title = cached.title;
      if (!item.description && cached.description) item.description = cached.description;
      if (!item.labels?.length && cached.labels?.length) item.labels = cached.labels;
      if (item.priceIdr <= 0 && cached.priceIdr > 0) item.priceIdr = cached.priceIdr;
      if (!item.images?.length && cached.images?.length) item.images = cached.images;
    }

    const isComplete = Boolean(item.title) && (item.images?.length || 0) > 0 && item.priceIdr > 0;
    if (!isComplete) {
      totalIncomplete++;
      if (needHtml.length < MAX_HTML_PER_RUN) {
        needHtml.push(url);
      }
    }
  }

  console.log(`[AUTO-BATCH] Total URL=${allUrls.length} | Belum lengkap=${totalIncomplete} | Diproses run ini=${needHtml.length}`);

  let idx = 0;
  let okCount = 0;
  let failCount = 0;
  let sinceSave = 0;

  async function worker() {
    while (idx < needHtml.length) {
      const i = idx++;
      const url = needHtml[i];
      let record = feedMap.get(url);

      try {
        const html = await fetchText(url, limiter);
        record = enrichFromHtml(record, html, url);
        feedMap.set(url, record);
        cache[url] = record;
        okCount++;
        sinceSave++;

        if (sinceSave >= CACHE_SAVE_EVERY) {
          sinceSave = 0;
          await saveCache(cache);
        }
      } catch {
        failCount++;
      }

      if ((i + 1) % 50 === 0 || i + 1 === needHtml.length) {
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`[PROGRESS] ${i + 1}/${needHtml.length} | ok=${okCount} | fail=${failCount} | conc=${limiter.limit} | ${elapsed}s`);
      }
      if (BASE_DELAY_MS > 0) await sleep(BASE_DELAY_MS);
    }
  }

  if (needHtml.length > 0) {
    await Promise.all(Array.from({ length: Math.min(INITIAL_CONCURRENCY, needHtml.length) }, () => worker()));
  }

  for (const [url, rec] of feedMap.entries()) {
    cache[url] = rec;
  }
  await saveCache(cache);

  // 4. Bangun docs/feed.xml dari SELURUH produk yang sudah lengkap
  const fallbackDate = new Date().toISOString().slice(0, 10);
  const seenIds = new Set();
  const finalItems = [];
  let skippedNoImg = 0;
  let skippedNoPrice = 0;

  for (let i = 0; i < allUrls.length; i++) {
    const rec = feedMap.get(allUrls[i]);
    const { item, reason } = finalizeMerchantItem(rec, fallbackDate);
    if (item) {
      if (seenIds.has(item.id)) item.id = `${item.id.slice(0, 42)}_${i}`;
      seenIds.add(item.id);
      finalItems.push(item);
    } else if (reason === 'no_price') {
      skippedNoPrice++;
    } else {
      skippedNoImg++;
    }
  }

  await fs.mkdir(OUT_DIR, { recursive: true });
  const xml = buildFeedXml(finalItems);
  await fs.writeFile(path.join(OUT_DIR, 'feed.xml'), xml, 'utf8');

  const sec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  const report = {
    generated_at: new Date().toISOString(),
    site_url: SITE_URL,
    total_urls: allUrls.length,
    total_incomplete_before_run: totalIncomplete,
    html_batch_limit: MAX_HTML_PER_RUN,
    html_requested: needHtml.length,
    html_ok: okCount,
    html_fail: failCount,
    valid_items: finalItems.length,
    skipped_no_image_or_title: skippedNoImg,
    skipped_no_price: skippedNoPrice,
    duration_seconds: sec
  };
  await fs.writeFile(path.join(OUT_DIR, 'feed-report.json'), JSON.stringify(report, null, 2), 'utf8');

  console.log(`[DONE] ${finalItems.length} item valid di ${OUT_DIR}/feed.xml | sisa_belum_lengkap=${Math.max(0, totalIncomplete - okCount)} | ok=${okCount} fail=${failCount} | durasi=${sec}s`);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
