import fs from 'node:fs/promises';
import path from 'node:path';

const SITE_URL = (process.env.SITE_URL || 'https://www.furnituresultan.com').replace(/\/+$/, '');
const OUT_DIR = process.env.FEED_OUT_DIR || 'docs';
const DEFAULT_BRAND = 'Sultan Klasik Furniture';
const MAX_RESULTS = 150;

// Konfigurasi harga & kebijakan pengiriman/pengembalian di XML
const FALLBACK_PRICE_IDR = Math.max(0, Number(process.env.FEED_FALLBACK_PRICE_IDR || 0));
const ALLOW_NO_PRICE = process.env.FEED_ALLOW_NO_PRICE === '1';

const SHIPPING_COUNTRY = process.env.FEED_SHIPPING_COUNTRY || 'ID';
const SHIPPING_SERVICE = process.env.FEED_SHIPPING_SERVICE || 'Ekspedisi Truk Mebel Jepara';
const SHIPPING_PRICE_IDR = Math.max(0, Number(process.env.FEED_SHIPPING_PRICE_IDR || 0));
const MIN_HANDLING_TIME = Math.max(0, Number(process.env.FEED_MIN_HANDLING_TIME || 1));
const MAX_HANDLING_TIME = Math.max(MIN_HANDLING_TIME, Number(process.env.FEED_MAX_HANDLING_TIME || 14));
const MIN_TRANSIT_TIME = Math.max(0, Number(process.env.FEED_MIN_TRANSIT_TIME || 2));
const MAX_TRANSIT_TIME = Math.max(MIN_TRANSIT_TIME, Number(process.env.FEED_MAX_TRANSIT_TIME || 7));

// Label kebijakan pengembalian (opsional, samakan dengan label di Merchant Center)
const RETURN_POLICY_LABEL = (process.env.FEED_RETURN_POLICY_LABEL || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escapeXml(str = '') {
  return String(str)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, "&apos;");
}
function stripHtml(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/ /gi, ' ')
    .replace(/&/gi, '&')
    .replace(/"/gi, '"')
    .replace(/'|'/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function toHdImage(url = '') {
  if (!url) return '';
  let u = String(url).trim();
  if (u.startsWith('//')) u = 'https:' + u;
  if (u.startsWith('http://')) u = 'https://' + u.slice(7);

  if (/googleusercontent\.com|bp\.blogspot\.com/.test(u)) {
    // 1. Format parameter di ujung URL (=s72-c, =w200-h200-p, dll.)
    u = u.replace(/=(s|w|h)\d+[^&#?]*/i, '=s1600');
    // 2. Format folder di tengah path (/s72-c/, /s320/, /w200-h200-c/, dll.)
    u = u.replace(/\/(s|w|h)\d+(?:-[a-z0-9]+)*\//gi, '/s1600/');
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

  // 1. Cek JSON-LD di dalam isi postingan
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

  // 2. Regex harga format Rupiah / IDR di teks artikel
  const plain = stripHtml(rawHtml);
  const rpMatch = plain.match(/(?:Rp\.?|IDR)\s*([\d]{1,3}(?:[.,]\d{3})+|\d{6,})/i);
  if (rpMatch) {
    const num = Number(rpMatch[1].replace(/[^\d]/g, ''));
    if (num >= 50000) return num;
  }

  return 0;
}

function extractAvailability(rawHtml = '') {
  const s = String(rawHtml || '').toLowerCase();
  if (s.includes('instock') || s.includes('in stock') || s.includes('ready stock')) return 'in stock';
  if (s.includes('outofstock') || s.includes('out of stock') || s.includes('habis')) return 'out of stock';
  return 'preorder';
}

function isProductUrl(url = '') {
  if (!url.startsWith(SITE_URL + '/')) return false;
  if (/\/p\/|\/search\/|\?q=|\/feeds\//.test(url)) return false;
  return /\.html$/i.test(url);
}

async function fetchJsonWithRetry(url, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': `Mozilla/5.0 (compatible; SultanFeedBot/Fast; +${SITE_URL}/)`,
          'Accept': 'application/json'
        }
      });
      if (res.ok) return await res.json();
      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt === retries) throw err;
      await sleep(800 * (attempt + 1));
    }
  }
}

async function fetchAllFromJsonFeed() {
  const items = [];
  const seenIds = new Set();
  let startIndex = 1;

  while (true) {
    const endpoint = `${SITE_URL}/feeds/posts/default?alt=json&start-index=${startIndex}&max-results=${MAX_RESULTS}`;
    const data = await fetchJsonWithRetry(endpoint);
    const entries = data?.feed?.entry || [];
    if (!entries.length) break;

    for (const e of entries) {
      const link = (e.link || []).find((l) => l.rel === 'alternate')?.href?.trim() || '';
      if (!link || !isProductUrl(link)) continue;

      const title = stripHtml(e.title?.$t || '').slice(0, 150);
      const contentHtml = e.content?.$t || e.summary?.$t || '';
      const bodyImgs = Array.from(contentHtml.matchAll(/<img[^>]+src=["']([^"']+)["']/gi))
        .map((m) => toHdImage(m[1]))
        .filter(isValidImageUrl);
      const thumb = e['media$thumbnail']?.url ? toHdImage(e['media$thumbnail'].url) : '';
      const images = Array.from(new Set([thumb, ...bodyImgs].filter(isValidImageUrl))).slice(0, 10);
      const image = images[0] || '';
      if (!title || !image) continue;

      const priceIdr = extractPriceFromContent(contentHtml) || FALLBACK_PRICE_IDR;
      if (!ALLOW_NO_PRICE && priceIdr <= 0) continue;

      const pubDate = normalizeIsoDate(e.published?.$t || e.updated?.$t || '');
      const labels = (e.category || []).map((c) => c.term).filter(Boolean);
      const availability = extractAvailability(contentHtml);
      const seoTail = ' Diproduksi oleh Sultan Klasik Furniture Jepara — spesialis furniture klasik mewah, suar, trembesi solid, kayu jati, dan mahoni pilihan sejak 2004.';
      let desc = stripHtml(contentHtml || title);
      if (!/klasik/i.test(desc) || !/suar/i.test(desc) || !/trembesi/i.test(desc) || !/jati/i.test(desc) || !/mahoni/i.test(desc)) {
        desc = `${desc}${seoTail}`.trim();
      }
      desc = desc.slice(0, 4800);

      let id = link.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-48);
      if (seenIds.has(id)) {
        id = `${id.slice(0, 42)}_${items.length}`;
      }
      seenIds.add(id);

      items.push({
        id,
        title,
        description: desc,
        link,
        image_link: image,
        additional_image_link: images.slice(1, 10),
        availability,
        availability_date: (availability === 'preorder' || availability === 'backorder') ? pubDate : '',
        price: priceIdr > 0 ? `${priceIdr} IDR` : '',
        condition: 'new',
        brand: DEFAULT_BRAND,
        identifier_exists: 'no',
        google_product_category: '636',
        product_type: labels.length
          ? `Furniture Jepara > ${labels.slice(0, 3).join(' > ')}`
          : 'Furniture Jepara > Klasik, Suar, Trembesi, Jati & Mahoni',
        material: detectMaterial(`${title} ${labels.join(' ')} ${desc}`)
      });
    }

    const total = Number(data?.feed?.openSearch$totalResults?.$t || 0);
    console.log(`[JSON-FEED] Progress start-index=${startIndex} | terkumpul valid=${items.length}${total ? ` (total post=${total})` : ''}`);
    startIndex += entries.length;
    if (total && startIndex > total) break;
    await sleep(150);
  }

  return items;
}

function buildFeedXml(items) {
  const xmlItems = items.map((it) => {
    const extra = it.additional_image_link
      .map((u) => `      <g:additional_image_link>${escapeXml(u)}</g:additional_image_link>`)
      .join('\n');

    const shippingBlock = SHIPPING_PRICE_IDR > 0
      ? [
          '      <g:shipping>',
          `        <g:country>${escapeXml(SHIPPING_COUNTRY)}</g:country>`,
          `        <g:service>${escapeXml(SHIPPING_SERVICE)}</g:service>`,
          `        <g:price>${SHIPPING_PRICE_IDR} IDR</g:price>`,
          `        <g:min_handling_time>${MIN_HANDLING_TIME}</g:min_handling_time>`,
          `        <g:max_handling_time>${MAX_HANDLING_TIME}</g:max_handling_time>`,
          `        <g:min_transit_time>${MIN_TRANSIT_TIME}</g:min_transit_time>`,
          `        <g:max_transit_time>${MAX_TRANSIT_TIME}</g:max_transit_time>`,
          '      </g:shipping>'
        ].join('\n')
      : '';

    const returnPolicyBlock = RETURN_POLICY_LABEL
      ? `      <g:return_policy_label>${escapeXml(RETURN_POLICY_LABEL)}</g:return_policy_label>`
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
      returnPolicyBlock,
      '    </item>'
    ].filter(Boolean).join('\n');
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>${escapeXml(DEFAULT_BRAND)} — Merchant Center Feed</title>
    <link>${escapeXml(SITE_URL)}</link>
    <description>Sultan Furniture adalah home industry sekaligus supplier mebel jati Jepara terpercaya yang berlokasi langsung di pusat kerajinan ukir Jl. Dr. Sutomo No. 26, Jepara, Jawa Tengah 59417. Kami memproduksi dan menyuplai beragam koleksi furniture berkualitas tinggi dengan gaya Classic, Modern, Contemporary, hingga Minimalist untuk kebutuhan hunian, proyek interior, maupun reseller.</description>
${xmlItems}
  </channel>
</rss>
`;
}

async function main() {
  const startedAt = Date.now();
  const items = await fetchAllFromJsonFeed();
  const xml = buildFeedXml(items);

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'feed.xml'), xml, 'utf8');
  await fs.writeFile('feed.xml', xml, 'utf8');

  const indexHtml = `<!doctype html>
<html lang="id">
<head><meta charset="utf-8"><title>${escapeXml(DEFAULT_BRAND)} Feed</title></head>
<body>
  <h1>${escapeXml(DEFAULT_BRAND)} — Google Merchant Center Feed</h1>
  <p>Total produk valid: <strong>${items.length}</strong></p>
  <p><a href="./feed.xml">Buka feed.xml</a></p>
</body>
</html>`;
  await fs.writeFile(path.join(OUT_DIR, 'index.html'), indexHtml, 'utf8');

  const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[DONE] ${items.length} item valid ditulis ke ${OUT_DIR}/feed.xml dan feed.xml dalam ${sec}s`);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
