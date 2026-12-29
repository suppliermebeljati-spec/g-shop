import fs from 'node:fs/promises';
import path from 'node:path';

const SITE_URL = (process.env.SITE_URL || 'https://www.furnituresultan.com').replace(/\/+$/, '');
const CONCURRENCY = Math.max(1, Number(process.env.FEED_CONCURRENCY || 2));
const DELAY_MS = Math.max(0, Number(process.env.FEED_DELAY_MS || 600));
const MAX_RETRIES = Math.max(1, Number(process.env.FEED_MAX_RETRIES || 5));
const CACHE_FILE = process.env.FEED_CACHE_FILE || '.cache/feed-pages.json';
const OUT_DIR = process.env.FEED_OUT_DIR || 'docs';
const DEFAULT_BRAND = 'Sultan Klasik Furniture';
const USE_RSS_FALLBACK = process.env.FEED_RSS_FALLBACK !== '0';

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
  if (/googleusercontent|bp\.blogspot/.test(url)) {
    return url
      .replace(/=(s|w)\d+[^&]*/i, '=w1200-rw')
      .replace(/\/(s\d+|w\d+(?:-h\d+)?[^/]*?)(-rw)?\//i, '/w1200-rw/');
  }
  return url;
}

async function fetchWithRetry(url, { retries = MAX_RETRIES, baseDelay = 700, timeoutMs = 15000 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; SultanFeedBot/1.0; +' + SITE_URL + '/)',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      clearTimeout(timer);

      if (res.ok) return await res.text();

      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : baseDelay * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
        if (attempt < retries) {
          await sleep(Math.min(waitMs, 30000));
          continue;
        }
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      if (attempt === retries) throw err;
      const waitMs = baseDelay * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
      await sleep(Math.min(waitMs, 30000));
    }
  }
}

function extractLocs(xml = '') {
  const urls = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    urls.push(m[1].trim());
  }
  return urls;
}

function isProductCandidate(url = '') {
  if (!url.startsWith(SITE_URL)) return false;
  if (/\/p\/|\/search\/|\?q=|\/feeds\//.test(url)) return false;
  return /\.html$/i.test(url);
}

async function collectSitemapUrls() {
  const roots = [
    `${SITE_URL}/sitemap.xml`,
    `${SITE_URL}/sitemap-pages.xml`,
    `${SITE_URL}/feeds/posts/default?alt=rss&max-results=500`
  ];
  const seenSitemaps = new Set();
  const candidates = new Set();
  const rssFallbackMap = new Map();

  async function parseRssFallback(rssXml) {
    const items = rssXml.split(/<item>/i).slice(1);
    for (const raw of items) {
      const link = (raw.match(/<link>\s*([^<]+?)\s*<\/link>/i) || [])[1]?.trim();
      if (!link || !isProductCandidate(link)) continue;
      const title = stripHtml((raw.match(/<title>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i) || [])[1] || '');
      const desc = stripHtml((raw.match(/<description>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/description>/i) || [])[1] || '');
      const thumb = (raw.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i) || [])[1] || '';
      const pubDate = (raw.match(/<pubDate>\s*([^<]+?)\s*<\/pubDate>/i) || [])[1] || '';
      candidates.add(link);
      rssFallbackMap.set(link, {
        id: link,
        link,
        title,
        description: desc.slice(0, 4800),
        image_link: toHdImage(thumb),
        price: '',
        availability: 'preorder',
        availability_date: pubDate ? new Date(pubDate).toISOString().slice(0, 10) : '',
        brand: DEFAULT_BRAND,
        condition: 'new'
      });
    }
  }

  for (const root of roots) {
    if (seenSitemaps.has(root)) continue;
    seenSitemaps.add(root);
    console.log(`[SITEMAP] ${root}`);
    try {
      const xml = await fetchWithRetry(root, { retries: 3 });
      if (root.includes('alt=rss')) {
        await parseRssFallback(xml);
        continue;
      }
      const locs = extractLocs(xml);
      for (const loc of locs) {
        if (/sitemap\.xml\?page=\d+/i.test(loc) && !seenSitemaps.has(loc)) {
          seenSitemaps.add(loc);
          console.log(`[SITEMAP] ${loc}`);
          try {
            const subXml = await fetchWithRetry(loc, { retries: 3 });
            for (const u of extractLocs(subXml)) {
              if (isProductCandidate(u)) candidates.add(u);
            }
          } catch (e) {
            console.warn(`[WARN] Gagal sub-sitemap ${loc}: ${e.message}`);
          }
        } else if (isProductCandidate(loc)) {
          candidates.add(loc);
        }
      }
    } catch (e) {
      console.warn(`[WARN] Gagal sitemap ${root}: ${e.message}`);
    }
  }

  return { urls: Array.from(candidates), rssFallbackMap };
}

function parseProductFromHtml(url, html) {
  const ldBlocks = [];
  const ldRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = ldRe.exec(html)) !== null) {
    ldBlocks.push(m[1].trim());
  }

  let product = null;
  for (const block of ldBlocks) {
    try {
      const json = JSON.parse(block);
      const graph = Array.isArray(json['@graph']) ? json['@graph'] : [json];
      for (const node of graph) {
        if (node && node['@type'] === 'Product') {
          product = node;
          break;
        }
      }
      if (product) break;
    } catch {}
  }

  const titleMeta = (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const descMeta = (html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const imgMeta = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';

  const offer = product?.offers ? (Array.isArray(product.offers) ? product.offers[0] : product.offers) : null;
  const rawPrice = offer?.price ?? '';
  const numPrice = Number(String(rawPrice).replace(/[^\d]/g, ''));
  const priceStr = numPrice > 0 ? `${numPrice} IDR` : '';

  const availRaw = String(offer?.availability || '').toLowerCase();
  const availability = availRaw.includes('instock')
    ? 'in stock'
    : availRaw.includes('outofstock')
      ? 'out of stock'
      : 'preorder';

  const availabilityDate =
    offer?.availabilityStarts ||
    offer?.availabilityDate ||
    offer?.availability_date ||
    product?.availabilityStarts ||
    '';

  const imgs = Array.isArray(product?.image)
    ? product.image
    : product?.image
      ? [product.image]
      : imgMeta
        ? [imgMeta]
        : [];
  const mainImg = toHdImage(imgs[0] || imgMeta || '');
  const extraImgs = imgs.slice(1, 10).map((u) => toHdImage(u)).filter(Boolean);

  const seoSuffix = ' Diproduksi oleh Sultan Klasik Furniture Jepara — spesialis furniture klasik mewah, suar, trembesi solid, kayu jati, dan mahoni pilihan sejak 2004.';
  let description = stripHtml(product?.description || descMeta || titleMeta || '');
  if (!/klasik/i.test(description) || !/suar/i.test(description) || !/trembesi/i.test(description)) {
    description = (description + seoSuffix).trim();
  }

  return {
    id: String(product?.sku || url).slice(0, 50),
    link: url,
    title: stripHtml(product?.name || titleMeta || url).slice(0, 150),
    description: description.slice(0, 4800),
    image_link: mainImg,
    additional_image_link: extraImgs,
    price: priceStr,
    availability,
    availability_date: availabilityDate ? String(availabilityDate).slice(0, 10) : '',
    brand: stripHtml(product?.brand?.name || DEFAULT_BRAND),
    condition: 'new',
    updated_at: new Date().toISOString()
  };
}

function buildRssXml(items) {
  const xmlItems = items.map((it) => {
    const extraImgTags = (it.additional_image_link || [])
      .map((u) => `      <g:additional_image_link>${escapeXml(u)}</g:additional_image_link>`)
      .join('\n');
    return [
      '    <item>',
      `      <g:id>${escapeXml(it.id)}</g:id>`,
      `      <g:title>${escapeXml(it.title)}</g:title>`,
      `      <g:description>${escapeXml(it.description)}</g:description>`,
      `      <g:link>${escapeXml(it.link)}</g:link>`,
      `      <g:image_link>${escapeXml(it.image_link)}</g:image_link>`,
      extraImgTags,
      it.price ? `      <g:price>${escapeXml(it.price)}</g:price>` : '',
      `      <g:availability>${escapeXml(it.availability)}</g:availability>`,
      it.availability_date ? `      <g:availability_date>${escapeXml(it.availability_date)}</g:availability_date>` : '',
      `      <g:brand>${escapeXml(it.brand)}</g:brand>`,
      `      <g:condition>${escapeXml(it.condition || 'new')}</g:condition>`,
      '    </item>'
    ].filter(Boolean).join('\n');
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>${escapeXml(DEFAULT_BRAND)} — Product Feed</title>
    <link>${escapeXml(SITE_URL)}</link>
    <description>Katalog Google Merchant Center untuk furniture klasik, suar, trembesi, kayu jati, dan mahoni Jepara.</description>
${xmlItems}
  </channel>
</rss>
`;
}

async function loadCache() {
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function saveCache(cache) {
  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await fs.writeFile(CACHE_FILE, JSON.stringify(cache), 'utf8');
}

async function main() {
  const cache = await loadCache();
  const { urls, rssFallbackMap } = await collectSitemapUrls();
  console.log(`[INFO] Total URL kandidat produk: ${urls.length}`);

  let idx = 0;
  let okCount = 0;
  let cacheCount = 0;
  let rssCount = 0;
  let failCount = 0;
  const results = [];

  async function worker() {
    while (idx < urls.length) {
      const current = idx++;
      const url = urls[current];
      try {
        const html = await fetchWithRetry(url);
        const item = parseProductFromHtml(url, html);
        if (item.title && item.image_link) {
          cache[url] = item;
          results.push(item);
          okCount++;
        }
      } catch (err) {
        console.warn(`[WARN] Gagal fetch ${url}: Gagal fetch ${url}: ${err.message}`);
        if (cache[url]) {
          results.push(cache[url]);
          cacheCount++;
        } else if (USE_RSS_FALLBACK && rssFallbackMap.has(url)) {
          results.push(rssFallbackMap.get(url));
          rssCount++;
        } else {
          failCount++;
        }
      }
      if ((current + 1) % 100 === 0) {
        console.log(`[PROGRESS] ${current + 1}/${urls.length} halaman diproses`);
      }
      if (DELAY_MS > 0) await sleep(DELAY_MS);
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, () => worker());
  await Promise.all(workers);

  await saveCache(cache);
  await fs.mkdir(OUT_DIR, { recursive: true });

  const feedXml = buildRssXml(results);
  await fs.writeFile(path.join(OUT_DIR, 'feed.xml'), feedXml, 'utf8');

  console.log(`[DONE] Total item feed: ${results.length} (live=${okCount}, cache=${cacheCount}, rss=${rssCount}, skip=${failCount})`);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
