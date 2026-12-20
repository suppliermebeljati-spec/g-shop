import fs from 'node:fs';
import path from 'node:path';

const CONFIG = {
  SITE: 'https://www.furnituresultan.com',
  SITEMAP_URL: 'https://www.furnituresultan.com/sitemap.xml',
  CONCURRENCY: 12,
  MAX_URLS: 15000,
  SKIP_ESTIMATED_PRICE: false,
  // Masukkan produk preorder/backorder sesuai dokumentasi Google Merchant Center
  // (wajib menyertakan g:availability_date berformat ISO 8601, maks. 1 tahun ke depan)
  SKIP_PREORDER: false,
  SKIP_PREORDER_WITHOUT_DATE: false,
  // Estimasi default (hari dari hari ini) jika preorder tidak punya tanggal di HTML/JSON-LD
  PREORDER_DEFAULT_DAYS: 21,
  UPGRADE_BLOGGER_IMAGE_SIZE: 's1600',
  // Batas maksimal additional_image_link per produk di Google Merchant Center
  MAX_ADDITIONAL_IMAGES: 10,
  DEFAULT_BRAND: 'Sultan Klasik Furniture',
  OUTPUT_FILE: 'docs/feed.xml'
};

const stats = {
  totalUrls: 0,
  fetchedOk: 0,
  fetchFailed: 0,
  included: 0,
  duplicate: 0,
  noSchema: 0,
  missingImage: 0,
  missingPrice: 0,
  missingOther: 0,
  estimatedPrice: 0,
  preorderSkipped: 0,
  preorderNoDate: 0,
  productsWithMultipleImages: 0
};

async function main() {
  const urls = await getAllSitemapUrls(CONFIG.SITEMAP_URL);
  const limitedUrls = urls.slice(0, CONFIG.MAX_URLS);
  stats.totalUrls = limitedUrls.length;
  console.log(`Found ${limitedUrls.length} URLs from sitemap.xml`);

  const products = [];
  const seenIds = new Set();

  for (let i = 0; i < limitedUrls.length; i += CONFIG.CONCURRENCY) {
    const batch = limitedUrls.slice(i, i + CONFIG.CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (url) => {
        try {
          const html = await fetchTextWithRetry(url);
          stats.fetchedOk++;
          return parseProductPage(url, html);
        } catch {
          stats.fetchFailed++;
          return null;
        }
      })
    );

    for (const product of results) {
      if (!product) continue;
      if (seenIds.has(product.id)) {
        stats.duplicate++;
        continue;
      }
      seenIds.add(product.id);
      stats.included++;
      if (product.additional_image_links.length > 0) {
        stats.productsWithMultipleImages++;
      }
      products.push(product);
    }

    if ((i + CONFIG.CONCURRENCY) % 120 === 0) {
      console.log(`Processed ${Math.min(i + CONFIG.CONCURRENCY, limitedUrls.length)}/${limitedUrls.length}...`);
    }
  }

  const xml = buildRssFeed(products);
  const outPath = path.resolve(CONFIG.OUTPUT_FILE);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, xml, 'utf8');

  console.log('=== RINGKASAN FEED (SITEMAP) ===');
  console.log(JSON.stringify(stats, null, 2));
  console.log(`Generated ${products.length} products -> ${CONFIG.OUTPUT_FILE}`);
}

async function fetchTextWithRetry(url, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'SultanFurnitureProductFeed/3.2' }
      });
      if (res.ok) return await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, attempt * 800));
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, attempt * 800));
    } finally {
      clearTimeout(timer);
    }
  }
}

async function getAllSitemapUrls(sitemapUrl) {
  const xml = await fetchTextWithRetry(sitemapUrl);
  const locs = extractLocs(xml);

  if (/<sitemapindex\b/i.test(xml)) {
    const allUrls = [];
    for (const subSitemapUrl of locs) {
      try {
        const subXml = await fetchTextWithRetry(subSitemapUrl);
        allUrls.push(...extractLocs(subXml));
      } catch (err) {
        console.warn(`Gagal baca sub-sitemap ${subSitemapUrl}: ${err.message}`);
      }
    }
    return [...new Set(allUrls)];
  }

  return [...new Set(locs)];
}

function extractLocs(xml) {
  const locs = [];
  const regex = /<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/gi;
  let match;
  while ((match = regex.exec(xml)) !== null) {
    const url = decodeHtml(match[1].trim());
    if (url.startsWith('http')) locs.push(url);
  }
  return locs;
}

function parseProductPage(url, html) {
  const jsonLd = extractJsonLdProduct(html);
  const hasMicrodata = /schema\.org\/Product|itemprop\s*=\s*["']price["']/i.test(html);

  if (!hasMicrodata && !jsonLd) {
    stats.noSchema++;
    return null;
  }

  const title =
    extractProp(html, 'name', 'content') ||
    extractProp(html, 'name', null) ||
    jsonLd?.name ||
    extractMeta(html, 'property', 'og:title') ||
    extractTitleTag(html) ||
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
    extractMeta(html, 'name', 'description') ||
    '';

  // Kumpulkan SEMUA gambar dari JSON-LD, Microdata, OpenGraph, dan tag <img>
  const allImages = extractAllImages(html, jsonLd);
  const primaryImage = allImages[0] || '';
  const additionalImages = allImages.slice(1, 1 + CONFIG.MAX_ADDITIONAL_IMAGES);

  const category = extractProp(html, 'category', null) || jsonLd?.category || '';
  const availabilityHref =
    extractProp(html, 'availability', 'href') ||
    offer?.availability ||
    '';
  const availabilityDateRaw =
    extractProp(html, 'availabilityStarts', 'content') ||
    extractProp(html, 'availability_date', 'content') ||
    extractProp(html, 'availabilityStarts', 'href') ||
    offer?.availabilityStarts ||
    '';

  const price = parsePrice(priceRaw);
  const id = sku || url;

  if (!primaryImage) {
    stats.missingImage++;
    return null;
  }
  if (!price) {
    stats.missingPrice++;
    return null;
  }
  if (!id || !title || !url) {
    stats.missingOther++;
    return null;
  }

  const pageText = stripHtml(html).toLowerCase();
  if (CONFIG.SKIP_ESTIMATED_PRICE && pageText.includes('estimasi harga')) {
    stats.estimatedPrice++;
    return null;
  }

  const availability = mapAvailability(availabilityHref);
  let availabilityDate = normalizeAvailabilityDate(availabilityDateRaw);

  if (CONFIG.SKIP_PREORDER && (availability === 'preorder' || /pre[-\s]?order|presale/i.test(availabilityHref))) {
    stats.preorderSkipped++;
    return null;
  }

  if ((availability === 'preorder' || availability === 'backorder') && !availabilityDate) {
    const handlingDays =
      Number(offer?.shippingDetails?.deliveryTime?.handlingTime?.maxValue) ||
      Number(offer?.shippingDetails?.deliveryTime?.handlingTime?.minValue) ||
      0;

    if (handlingDays > 0) {
      availabilityDate = getFutureIsoDate(Math.min(handlingDays, 365));
    } else if (CONFIG.SKIP_PREORDER_WITHOUT_DATE) {
      stats.preorderNoDate++;
      return null;
    } else if (CONFIG.PREORDER_DEFAULT_DAYS > 0) {
      availabilityDate = getFutureIsoDate(Math.min(CONFIG.PREORDER_DEFAULT_DAYS, 365));
    }
  }

  return {
    id: String(id).trim(),
    title: cleanText(title).substring(0, 150),
    description: cleanText(description).substring(0, 5000),
    link: url,
    image_link: primaryImage,
    additional_image_links: additionalImages,
    price: formatPrice(price, currency),
    availability,
    condition: 'new',
    brand: cleanText(brand),
    mpn: sku ? String(sku).trim() : '',
    product_type: cleanText(category),
    availability_date: availabilityDate
  };
}

function extractAllImages(html, jsonLd) {
  const candidates = [];

  const pushUrl = (raw) => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      for (const item of raw) pushUrl(item);
      return;
    }
    if (typeof raw === 'object') {
      if (raw.contentUrl || raw.url) {
        pushUrl(raw.contentUrl || raw.url);
      } else if (raw['@id']) {
        const refObj = findJsonLdById(html, raw['@id']);
        if (refObj) pushUrl(refObj.contentUrl || refObj.url);
      }
      return;
    }
    const upgraded = upgradeBloggerImage(decodeHtml(String(raw).trim()));
    if (!/^https?:\/\//i.test(upgraded)) return;
    // Abaikan gambar avatar/logo/ikon umum Blogger yang tidak relevan
    if (/\/s(?:16|24|32|48|64)\//i.test(upgraded)) return;
    if (/icon|favicon|sprite|spacer|blank\.gif|logo/i.test(upgraded) && !/googleusercontent\.com|bp\.blogspot\.com/i.test(upgraded)) return;
    candidates.push(upgraded);
  };

  // 1. Microdata itemprop (semua kemunculan)
  for (const val of extractAllProps(html, 'contentUrl', 'href')) pushUrl(val);
  for (const val of extractAllProps(html, 'image', 'content')) pushUrl(val);
  for (const val of extractAllProps(html, 'image', 'src')) pushUrl(val);
  for (const val of extractAllProps(html, 'image', 'href')) pushUrl(val);

  // 2. JSON-LD image (bisa string, object, atau array)
  if (jsonLd?.image) pushUrl(jsonLd.image);

  // 3. Meta og:image (semua kemunculan)
  const metaRegex = /<meta\b[^>]*>/gi;
  let metaMatch;
  while ((metaMatch = metaRegex.exec(html)) !== null) {
    const tag = metaMatch[0];
    if (getAttribute(tag, 'property').toLowerCase() === 'og:image') {
      pushUrl(getAttribute(tag, 'content'));
    }
  }

  // 4. Semua tag <img> di halaman (prioritaskan gambar dari CDN Blogger / googleusercontent)
  const imgRegex = /<img\b[^>]*>/gi;
  let imgMatch;
  while ((imgMatch = imgRegex.exec(html)) !== null) {
    const tag = imgMatch[0];
    const src = getAttribute(tag, 'data-src') || getAttribute(tag, 'src');
    if (src && /googleusercontent\.com|bp\.blogspot\.com/i.test(src)) {
      pushUrl(src);
    }
  }

  // Hapus duplikat dengan mempertahankan urutan prioritas
  return [...new Set(candidates)];
}

function upgradeBloggerImage(url) {
  if (!url) return '';
  let clean = String(url).trim();
  if (clean.startsWith('//')) clean = 'https:' + clean;
  if (clean.startsWith('http://')) clean = clean.replace(/^http:\/\//i, 'https://');
  if (!CONFIG.UPGRADE_BLOGGER_IMAGE_SIZE) return clean;
  if (!/googleusercontent\.com|bp\.blogspot\.com/i.test(clean)) return clean;
  return clean.replace(/\/(s\d+|w\d+(?:-h\d+)?(?:-[^/]+)?)\/([^/]+)$/, `/${CONFIG.UPGRADE_BLOGGER_IMAGE_SIZE}/$2`);
}

function getFutureIsoDate(days) {
  const dt = new Date(Date.now() + days * 86400000);
  const wib = new Date(dt.getTime() + 7 * 3600000);
  const yyyy = wib.getUTCFullYear();
  const mm = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T00:00:00+0700`;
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

function findJsonLdById(html, targetId) {
  if (!targetId) return null;
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item?.['@id'] === targetId) return item;
        if (Array.isArray(item?.['@graph'])) {
          const found = item['@graph'].find((g) => g?.['@id'] === targetId);
          if (found) return found;
        }
      }
    } catch {
      // Abaikan JSON-LD tidak valid
    }
  }
  return null;
}

function extractMeta(html, attrName, attrValue) {
  const regex = /<meta\b[^>]*>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const tag = match[0];
    if (getAttribute(tag, attrName).toLowerCase() === attrValue.toLowerCase()) {
      const content = getAttribute(tag, 'content');
      if (content) return decodeHtml(content);
    }
  }
  return '';
}

function extractTitleTag(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? cleanText(m[1]) : '';
}

function extractProp(html, property, attributeName) {
  const results = extractAllProps(html, property, attributeName);
  return results[0] || '';
}

function extractAllProps(html, property, attributeName) {
  const results = [];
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
      if (value) results.push(decodeHtml(value));
    } else {
      const tagNameMatch = tag.match(/^<([a-z][\w:-]*)/i);
      if (!tagNameMatch) continue;
      const tagName = tagNameMatch[1];
      const start = match.index + tag.length;
      const closeRegex = new RegExp('</' + escapeRegex(tagName) + '\\s*>', 'ig');
      closeRegex.lastIndex = start;
      const close = closeRegex.exec(html);
      if (close) {
        results.push(cleanText(html.substring(start, close.index)));
      }
    }
  }
  return results;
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
      if (Array.isArray(p.additional_image_links)) {
        for (const extraImg of p.additional_image_links) {
          xml += `<g:additional_image_link>${xmlEscape(extraImg)}</g:additional_image_link>`;
        }
      }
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
    .replace(/\[cite:\s*[^\]]*\]/gi, ' ')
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
