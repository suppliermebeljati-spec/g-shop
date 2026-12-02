import fs from 'node:fs';
import path from 'node:path';

const CONFIG = {
  SITE: 'https://www.furnituresultan.com',
  BLOGGER_FEED: 'https://www.furnituresultan.com/feeds/posts/default',
  POSTS_PER_PAGE: 150,
  MAX_POSTS: 10000,
  // Set false agar catatan "harga sewaktu-waktu dapat berubah" tidak membuang produk
  SKIP_ESTIMATED_PRICE: false,
  // Google Merchant Center mewajibkan availability_date untuk status preorder
  SKIP_PREORDER_WITHOUT_DATE: true,
  DEFAULT_BRAND: 'Sultan Klasik Furniture',
  OUTPUT_FILE: 'docs/feed.xml'
};

const stats = {
  totalEntries: 0,
  included: 0,
  duplicate: 0,
  noContent: 0,
  noSchema: 0,
  missingFieldOrPrice: 0,
  estimatedPrice: 0,
  preorderNoDate: 0
};

async function main() {
  const products = await getAllProducts();
  const xml = buildRssFeed(products);

  const outPath = path.resolve(CONFIG.OUTPUT_FILE);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, xml, 'utf8');

  console.log('=== RINGKASAN FEED ===');
  console.log(JSON.stringify(stats, null, 2));
  console.log(`Generated ${products.length} products -> ${CONFIG.OUTPUT_FILE}`);
}

async function fetchWithRetry(url, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'SultanFurnitureProductFeed/2.1' }
    });
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
      continue;
    }
    throw new Error(`Blogger feed HTTP ${res.status}: ${url}`);
  }
}

async function getAllProducts() {
  const products = [];
  const seenIds = new Set();
  let startIndex = 1;
  let totalResults = Infinity;

  while (startIndex <= totalResults && stats.totalEntries < CONFIG.MAX_POSTS) {
    const url =
      `${CONFIG.BLOGGER_FEED}?alt=json&max-results=${CONFIG.POSTS_PER_PAGE}&start-index=${startIndex}`;

    const res = await fetchWithRetry(url);
    const data = await res.json();
    const feedTotal = Number(data?.feed?.openSearch$totalResults?.$t || 0);
    if (feedTotal > 0) totalResults = feedTotal;

    const entries = data?.feed?.entry || [];
    if (!entries.length) break;

    for (const entry of entries) {
      stats.totalEntries++;
      const product = parseBloggerEntry(entry);
      if (!product) continue;
      if (seenIds.has(product.id)) {
        stats.duplicate++;
        continue;
      }
      seenIds.add(product.id);
      stats.included++;
      products.push(product);
    }

    startIndex += entries.length;
    await new Promise((r) => setTimeout(r, 150));
  }

  return products;
}

function parseBloggerEntry(entry) {
  let html = entry?.content?.$t || entry?.summary?.$t || '';
  if (!html) {
    stats.noContent++;
    return null;
  }

  html = decodeHtml(html);

  const jsonLd = extractJsonLdProduct(html);
  const hasMicrodata = /schema\.org\/Product/i.test(html);

  if (!hasMicrodata && !jsonLd) {
    stats.noSchema++;
    return null;
  }

  const title =
    extractProp(html, 'name', 'content') ||
    extractProp(html, 'name', null) ||
    jsonLd?.name ||
    entry?.title?.$t ||
    '';

  const sku = extractProp(html, 'sku', null) || jsonLd?.sku || '';
  const offer = Array.isArray(jsonLd?.offers) ? jsonLd.offers[0] : jsonLd?.offers;

  const priceRaw =
    extractProp(html, 'price', 'content') ||
    extractProp(html, 'price', null) ||
    offer?.price ||
    '';

  const currency =
    extractProp(html, 'priceCurrency', 'content') ||
    offer?.priceCurrency ||
    'IDR';

  const brand =
    extractProp(html, 'brand', null) ||
    (typeof jsonLd?.brand === 'string' ? jsonLd.brand : jsonLd?.brand?.name) ||
    CONFIG.DEFAULT_BRAND;

  const description =
    extractProp(html, 'description', 'content') ||
    extractProp(html, 'description', null) ||
    jsonLd?.description ||
    '';

  let image =
    extractProp(html, 'contentUrl', 'href') ||
    extractProp(html, 'image', 'content') ||
    extractProp(html, 'image', 'src') ||
    extractProp(html, 'image', 'href') ||
    (Array.isArray(jsonLd?.image) ? jsonLd.image[0] : jsonLd?.image) ||
    '';
  if (typeof image === 'object' && image?.url) image = image.url;
  if (!image) {
    const imgMatch = html.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/i);
    if (imgMatch) image = imgMatch[1];
  }

  const category = extractProp(html, 'category', null) || jsonLd?.category || '';
  const availabilityHref =
    extractProp(html, 'availability', 'href') ||
    offer?.availability ||
    '';
  const availabilityDate =
    extractProp(html, 'availabilityStarts', 'content') ||
    extractProp(html, 'availability_date', 'content') ||
    extractProp(html, 'availabilityStarts', 'href') ||
    offer?.availabilityStarts ||
    '';

  const url = getEntryUrl(entry);
  const price = parsePrice(priceRaw);
  const id = sku || url;

  if (!id || !title || !url || !image || !price) {
    stats.missingFieldOrPrice++;
    return null;
  }

  const pageText = stripHtml(html).toLowerCase();
  if (
    CONFIG.SKIP_ESTIMATED_PRICE &&
    pageText.includes('estimasi harga')
  ) {
    stats.estimatedPrice++;
    return null;
  }

  const availability = mapAvailability(availabilityHref);
  if (
    availability === 'preorder' &&
    CONFIG.SKIP_PREORDER_WITHOUT_DATE &&
    !normalizeAvailabilityDate(availabilityDate)
  ) {
    stats.preorderNoDate++;
    return null;
  }

  return {
    id: String(id).trim(),
    title: cleanText(title).substring(0, 150),
    description: cleanText(description).substring(0, 5000),
    link: url,
    image_link: String(image).trim(),
    price: formatPrice(price, currency),
    availability,
    condition: 'new',
    brand: cleanText(brand),
    mpn: sku ? String(sku).trim() : '',
    product_type: cleanText(category),
    availability_date: normalizeAvailabilityDate(availabilityDate)
  };
}

function extractJsonLdProduct(html) {
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item?.['@type'] === 'Product') return item;
        if (Array.isArray(item?.['@graph'])) {
          const found = item['@graph'].find((g) => g?.['@type'] === 'Product');
          if (found) return found;
        }
      }
    } catch {
      // Abaikan JSON-LD tidak valid
    }
  }
  return null;
}

function getEntryUrl(entry) {
  const links = entry?.link || [];
  const alt = links.find((l) => l.rel === 'alternate' && l.href);
  return alt ? alt.href : '';
}

function extractProp(html, property, attributeName) {
  const tagRegex = /<[a-z][^>]*>/gi;
  const targetProp = property.toLowerCase();
  let match;

  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[0];
    const itemprop = getAttribute(tag, 'itemprop');
    if (!itemprop) continue;

    const props = itemprop.toLowerCase().split(/\s+/);
    if (!props.includes(targetProp)) continue;

    if (attributeName) {
      const value = getAttribute(tag, attributeName);
      if (value) return decodeHtml(value);
    } else {
      const tagNameMatch = tag.match(/^<([a-z][\w:-]*)/i);
      if (!tagNameMatch) continue;
      const tagName = tagNameMatch[1];
      const start = match.index + tag.length;
      const closeRegex = new RegExp('</' + escapeRegex(tagName) + '\\s*>', 'ig');
      closeRegex.lastIndex = start;
      const close = closeRegex.exec(html);
      if (close) {
        return cleanText(html.substring(start, close.index));
      }
    }
  }
  return '';
}

function getAttribute(tag, name) {
  const regex = new RegExp(
    '\\b' + escapeRegex(name) + '\\s*=\\s*(["\'])(.*?)\\1',
    'i'
  );
  const match = tag.match(regex);
  return match ? match[2] : '';
}

function parsePrice(value) {
  if (!value) return 0;
  let clean = String(value).replace(/[^\d.,]/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(clean)) {
    clean = clean.replace(/\./g, '').replace(',', '.');
  } else {
    clean = clean.replace(/,/g, '');
  }
  const parsed = Number(clean);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function formatPrice(price, currency) {
  return `${price.toFixed(2)} ${String(currency || 'IDR').toUpperCase()}`;
}

function mapAvailability(href) {
  const value = String(href).toLowerCase();
  if (value.includes('preorder') || value.includes('presale')) return 'preorder';
  if (value.includes('backorder')) return 'backorder';
  if (value.includes('outofstock') || value.includes('soldout')) return 'out_of_stock';
  return 'in_stock';
}

function normalizeAvailabilityDate(value) {
  if (!value) return '';
  const date = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return `${date}T00:00:00+0700`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:?\d{2}|Z)$/i.test(date)) {
    return date.replace(/([+-]\d{2}):(\d{2})$/, '$1$2');
  }
  return '';
}

function buildRssFeed(products) {
  const items = products
    .map((p) => {
      let xml = '<item>';
      xml += `<g:id>${xmlEscape(p.id)}</g:id>`;
      xml += `<g:title>${xmlEscape(p.title)}</g:title>`;
      xml += `<g:description>${xmlEscape(p.description || p.title)}</g:description>`;
      xml += `<g:link>${xmlEscape(p.link)}</g:link>`;
      xml += `<g:image_link>${xmlEscape(p.image_link)}</g:image_link>`;
      xml += `<g:price>${xmlEscape(p.price)}</g:price>`;
      xml += `<g:availability>${xmlEscape(p.availability)}</g:availability>`;
      xml += '<g:condition>new</g:condition>';
      if (p.brand) xml += `<g:brand>${xmlEscape(p.brand)}</g:brand>`;
      if (p.mpn) xml += `<g:mpn>${xmlEscape(p.mpn)}</g:mpn>`;
      if (p.product_type) xml += `<g:product_type>${xmlEscape(p.product_type)}</g:product_type>`;
      if (p.availability_date) {
        xml += `<g:availability_date>${xmlEscape(p.availability_date)}</g:availability_date>`;
      }
      xml += '</item>';
      return xml;
    })
    .join('');

  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">' +
    '<channel>' +
    '<title>Sultan Furniture Product Feed</title>' +
    `<link>${xmlEscape(CONFIG.SITE)}</link>` +
    '<description>Automatically generated product feed from Sultan Furniture Blogger</description>' +
    items +
    '</channel></rss>'
  );
}

function cleanText(value) {
  return decodeHtml(String(value || ''))
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtml(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ');
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/\x26nbsp;/gi, ' ')
    .replace(/\x26amp;/gi, '&')
    .replace(/\x26quot;/gi, '"')
    .replace(/\x26#39;|\x26apos;/gi, "'")
    .replace(/\x26lt;/gi, '<')
    .replace(/\x26gt;/gi, '>')
    .replace(/\x26#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function xmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '\x26amp;')
    .replace(/</g, '\x26lt;')
    .replace(/>/g, '\x26gt;')
    .replace(/"/g, '\x26quot;')
    .replace(/'/g, '\x26apos;');
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
