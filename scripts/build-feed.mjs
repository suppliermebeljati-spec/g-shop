/**
 * Google Shopping Feed Generator - Sultan Klasik Furniture
 * Sumber: Sitemap XML https://www.furnituresultan.com/
 * Fitur:
 * - Crawl sitemap index & sitemap anak (mendukung ribuan URL)
 * - Fetch HTML produk dengan concurrency pool, timeout, dan retry
 * - Mengambil gambar HD (w1200-rw) dari JSON-LD Product / .pdp-gallery (BUKAN thumbnail s72-c)
 * - Mengambil deskripsi utuh dari .pdp-lead / JSON-LD Product
 * - Memperbaiki judul dobel kata
 * - Menyertakan label pengiriman & pengembalian custom furniture
 * - Sinkronisasi otomatis ke docs/feed.xml & feed.xml
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SITE_URL = "https://www.furnituresultan.com";
const SITEMAP_SEEDS = [
  `${SITE_URL}/sitemap.xml`,
  `${SITE_URL}/sitemap-pages.xml`,
];

const BRAND_NAME = "Sultan Klasik Furniture";
const CURRENCY = "IDR";
const SHIPPING_POLICY_URL = `${SITE_URL}/p/kebijakan-pengiriman.html`;
const RETURN_POLICY_URL = `${SITE_URL}/p/kebijakan-pengembalian-dan-pengembalian.html`;

const OUTPUT_PATHS = [
  path.resolve("docs/feed.xml"),
  path.resolve("feed.xml"),
];

const CONCURRENCY = Number(process.env.CONCURRENCY || 8);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 20000);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 3);
const MAX_SITEMAP_DEPTH = 3;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function escapeXml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeXmlEntities(str = "") {
  return String(str)
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripHtml(html = "") {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeUrl(url = "") {
  if (!url) return "";
  let clean = decodeXmlEntities(url).trim();
  clean = clean.replace(/^http:\/\//i, "https://");
  clean = clean.replace(/https?:\/\/pintu\.furnituresultan\.com/i, SITE_URL);
  clean = clean.replace(/https?:\/\/furnituresultan\.com/i, SITE_URL);
  clean = clean.replace(/[?&]m=1\b/gi, "");
  clean = clean.replace(/\?$/, "");
  return clean;
}

function upgradeBloggerImageToHD(url = "") {
  if (!url) return "";
  let clean = decodeXmlEntities(url).trim().replace(/^http:\/\//i, "https://");
  if (!clean.startsWith("https://") || clean.startsWith("data:")) return "";
  clean = clean.replace(
    /\/(?:s\d+(?:-c|-rw)?|w\d+(?:-h\d+)?(?:-rw|-c)?)\//i,
    "/w1200-rw/"
  );
  return clean;
}

function cleanDuplicateTitle(title = "") {
  let t = stripHtml(title);
  t = t.replace(/\b(Pintu Utama)\b(.*?)\b\1\b/i, "$1$2");
  t = t.replace(/\b(\w+(?:\s+\w+)?)\s+\1\b/gi, "$1");
  return t.replace(/\s+/g, " ").trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchTextWithRetry(url, retries = MAX_RETRIES) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/xml,text/xml,text/html,*/*;q=0.8",
        },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!resp.ok) {
        if (resp.status === 404) return null;
        throw new Error(`HTTP ${resp.status}`);
      }
      return await resp.text();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        await sleep(500 * attempt);
      }
    }
  }
  throw new Error(`Gagal fetch ${url}: ${lastErr?.message || lastErr}`);
}

function extractLocTags(xml = "") {
  const locs = [];
  const regex = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;
  let match;
  while ((match = regex.exec(xml)) !== null) {
    const normalized = normalizeUrl(match[1]);
    if (normalized) locs.push(normalized);
  }
  return locs;
}

function isProductUrl(url = "") {
  try {
    const u = new URL(url);
    if (!u.hostname.endsWith("furnituresultan.com")) return false;
    const p = u.pathname.toLowerCase();
    if (
      p === "/" ||
      p.startsWith("/p/") ||
      p.startsWith("/search") ||
      p.includes("sitemap") ||
      /\.(xml|jpg|jpeg|png|webp|gif|pdf|css|js)$/i.test(p)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function collectUrlsFromSitemaps() {
  const visitedSitemaps = new Set();
  const productUrls = new Set();
  const queue = SITEMAP_SEEDS.map((u) => ({ url: normalizeUrl(u), depth: 0 }));

  while (queue.length > 0) {
    const { url, depth } = queue.shift();
    if (!url || visitedSitemaps.has(url) || depth > MAX_SITEMAP_DEPTH) continue;
    visitedSitemaps.add(url);

    console.log(`[SITEMAP] ${url}`);
    let xml = null;
    try {
      xml = await fetchTextWithRetry(url, 2);
    } catch (err) {
      console.warn(`[WARN] Lewati sitemap ${url}: ${err.message}`);
      continue;
    }
    if (!xml) continue;

    const locs = extractLocTags(xml);
    const isSitemapIndex = /<sitemapindex\b/i.test(xml);

    for (const loc of locs) {
      if (isSitemapIndex || /sitemap.*\.xml(\?|$)/i.test(loc)) {
        if (!visitedSitemaps.has(loc)) {
          queue.push({ url: loc, depth: depth + 1 });
        }
      } else if (isProductUrl(loc)) {
        productUrls.add(loc);
      }
    }
  }

  return [...productUrls];
}

function extractTitleFromHtml(html = "") {
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1?.[1]) {
    const t = stripHtml(h1[1]);
    if (t) return t;
  }
  const ogTitle = html.match(
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i
  );
  if (ogTitle?.[1]) return stripHtml(ogTitle[1]);

  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return titleTag?.[1] ? stripHtml(titleTag[1].split("|")[0]) : "";
}

function extractJsonLdProduct(html = "") {
  const regex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const candidates = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.["@graph"])
          ? parsed["@graph"]
          : [parsed];

      for (const node of candidates) {
        if (!node || typeof node !== "object") continue;
        const type = node["@type"];
        const isProd =
          type === "Product" || (Array.isArray(type) && type.includes("Product"));
        if (isProd) return node;
      }
    } catch {
      // Abaikan JSON-LD rusak
    }
  }
  return null;
}

function extractMainProductImage(html = "", jsonLdProduct = null) {
  if (jsonLdProduct?.image) {
    const imgs = Array.isArray(jsonLdProduct.image)
      ? jsonLdProduct.image
      : [jsonLdProduct.image];
    for (const item of imgs) {
      const raw = typeof item === "string" ? item : item?.url || "";
      const hd = upgradeBloggerImageToHD(raw);
      if (hd) return hd;
    }
  }

  const galleryMatch = html.match(
    /<div[^>]*class=["'][^"']*pdp-gallery[^"']*["'][^>]*>[\s\S]*?<img[^>]+(?:data-src|src)=["']([^"']+)["']/i
  );
  if (galleryMatch?.[1]) {
    const hd = upgradeBloggerImageToHD(galleryMatch[1]);
    if (hd) return hd;
  }

  const ogImg = html.match(
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i
  );
  if (ogImg?.[1]) {
    const hd = upgradeBloggerImageToHD(ogImg[1]);
    if (hd) return hd;
  }

  const imgMatch = html.match(
    /<img[^>]+(?:data-src|src)=["'](https?:\/\/[^"']+)["']/i
  );
  if (imgMatch?.[1] && !/icon|logo|avatar|sprite/i.test(imgMatch[1])) {
    return upgradeBloggerImageToHD(imgMatch[1]);
  }

  return "";
}

function extractCleanDescription(html = "", jsonLdProduct = null, title = "") {
  const leadMatch = html.match(
    /<p[^>]*class=["'][^"']*pdp-lead[^"']*["'][^>]*>([\s\S]*?)<\/p>/i
  );
  if (leadMatch?.[1]) {
    const text = stripHtml(leadMatch[1]);
    if (text.length >= 40) return text.slice(0, 4900);
  }

  if (jsonLdProduct?.description) {
    const text = stripHtml(jsonLdProduct.description);
    if (text.length >= 40) return text.slice(0, 4900);
  }

  const metaDesc = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i
  );
  if (metaDesc?.[1]) {
    const text = stripHtml(metaDesc[1]);
    if (text.length >= 40) return text.slice(0, 4900);
  }

  return `${title} - Produk furnitur berkualitas langsung dari pengrajin Jepara, ${BRAND_NAME}. Info pengiriman: ${SHIPPING_POLICY_URL} | Info pengembalian: ${RETURN_POLICY_URL}`;
}

function extractPrice(html = "", jsonLdProduct = null) {
  const offer = Array.isArray(jsonLdProduct?.offers)
    ? jsonLdProduct.offers[0]
    : jsonLdProduct?.offers;

  const rawPrice = offer?.price ?? offer?.lowPrice;
  if (rawPrice !== undefined && rawPrice !== null) {
    const num = Number(String(rawPrice).replace(/[^\d.]/g, ""));
    if (!Number.isNaN(num) && num > 0) return `${Math.round(num)} ${CURRENCY}`;
  }

  const rpMatch = html.match(/Rp\s*([\d.]+)/i);
  if (rpMatch?.[1]) {
    const num = Number(rpMatch[1].replace(/\./g, ""));
    if (!Number.isNaN(num) && num > 0) return `${Math.round(num)} ${CURRENCY}`;
  }

  return "";
}

function extractAvailability(html = "", jsonLdProduct = null) {
  const offer = Array.isArray(jsonLdProduct?.offers)
    ? jsonLdProduct.offers[0]
    : jsonLdProduct?.offers;
  const availUrl = String(offer?.availability || "").toLowerCase();

  if (availUrl.includes("preorder")) return "preorder";
  if (availUrl.includes("outofstock")) return "out of stock";
  if (availUrl.includes("instock")) return "in stock";

  if (/pre-?order|custom\s+ukuran|14.{1,5}30\s+hari/i.test(html)) {
    return "preorder";
  }
  return "in stock";
}

function extractSku(html = "", jsonLdProduct = null, url = "") {
  if (jsonLdProduct?.sku) return String(jsonLdProduct.sku).trim();
  const skuMatch = html.match(/\b(SKF-[A-Z0-9-]+)\b/i);
  if (skuMatch?.[1]) return skuMatch[1].toUpperCase();

  // Hash pendek mencegah tabrakan ID antar URL produk yang mirip
  const hash = crypto.createHash("sha1").update(url).digest("hex").slice(0, 8).toUpperCase();
  const slug =
    url
      .split("/")
      .pop()
      ?.replace(/\.html$/i, "")
      .replace(/[^a-z0-9]+/gi, "-")
      .slice(0, 18)
      .toUpperCase() || "ITEM";
  return `SKF-${slug}-${hash}`;
}

function extractTableSpec(html = "", labelRegex) {
  const rowRegex = new RegExp(
    `<tr[^>]*>[\\s\\S]*?<th[^>]*>[^<]*${labelRegex}[^<]*<\\/th>[\\s\\S]*?<td[^>]*>([\\s\\S]*?)<\\/td>`,
    "i"
  );
  const m = html.match(rowRegex);
  return m?.[1] ? stripHtml(m[1]) : "";
}

function detectProductType(title = "", category = "") {
  const combined = `${title} ${category}`.toLowerCase();
  if (/pintu|kupu tarung|kusen/.test(combined)) return "Furniture > Pintu Kayu Klasik";
  if (/trembesi|suar|slab|meja makan/.test(combined)) return "Furniture > Meja Kayu Solid";
  if (/kursi|sofa/.test(combined)) return "Furniture > Kursi & Sofa";
  if (/lemari|buffet|nakas/.test(combined)) return "Furniture > Lemari & Penyimpanan";
  if (/dipan|tempat tidur|bed/.test(combined)) return "Furniture > Tempat Tidur";
  return "Furniture > Mebel Jepara";
}

function buildXmlItemFromHtml(url, html) {
  const jsonLdProduct = extractJsonLdProduct(html);
  const rawTitle = jsonLdProduct?.name || extractTitleFromHtml(html);
  const title = cleanDuplicateTitle(rawTitle);
  if (!title) return null;

  const imageLink = extractMainProductImage(html, jsonLdProduct);
  if (!imageLink) return null;

  const price = extractPrice(html, jsonLdProduct);
  if (!price) return null;

  const id = extractSku(html, jsonLdProduct, url);
  const description = extractCleanDescription(html, jsonLdProduct, title);
  const availability = extractAvailability(html, jsonLdProduct);
  const material =
    jsonLdProduct?.material || extractTableSpec(html, "Material(?:\\s+Utama)?") || "";
  const color = jsonLdProduct?.color || extractTableSpec(html, "Warna") || "";
  const category = Array.isArray(jsonLdProduct?.category)
    ? jsonLdProduct.category.join(", ")
    : jsonLdProduct?.category || "";
  const productType = detectProductType(title, category);

  const lines = [
    "    <item>",
    `      <g:id>${escapeXml(id)}</g:id>`,
    `      <g:title>${escapeXml(title.slice(0, 150))}</g:title>`,
    `      <g:description>${escapeXml(description)}</g:description>`,
    `      <g:link>${escapeXml(url)}</g:link>`,
    `      <g:image_link>${escapeXml(imageLink)}</g:image_link>`,
    `      <g:availability>${escapeXml(availability)}</g:availability>`,
    `      <g:price>${escapeXml(price)}</g:price>`,
    `      <g:brand>${escapeXml(BRAND_NAME)}</g:brand>`,
    `      <g:mpn>${escapeXml(id)}</g:mpn>`,
    `      <g:condition>new</g:condition>`,
    `      <g:identifier_exists>no</g:identifier_exists>`,
    `      <g:product_type>${escapeXml(productType)}</g:product_type>`,
    `      <g:google_product_category>Furniture</g:google_product_category>`,
  ];

  if (material) lines.push(`      <g:material>${escapeXml(material)}</g:material>`);
  if (color) lines.push(`      <g:color>${escapeXml(color)}</g:color>`);

  lines.push(
    "      <g:shipping>",
    "        <g:country>ID</g:country>",
    "        <g:service>Ekspedisi Khusus Mebel</g:service>",
    "        <g:price>0 IDR</g:price>",
    "      </g:shipping>",
    "      <g:shipping_label>custom-furniture</g:shipping_label>",
    "      <g:return_policy_label>non-returnable-custom</g:return_policy_label>",
    "    </item>"
  );

  return { id, xml: lines.join("\n") };
}

async function runPool(items, concurrency, worker) {
  const results = [];
  let index = 0;

  async function next() {
    while (index < items.length) {
      const currentIndex = index++;
      const item = items[currentIndex];
      const res = await worker(item, currentIndex);
      if (res) results.push(res);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(1, items.length)) },
    () => next()
  );
  await Promise.all(workers);
  return results;
}

async function main() {
  const urls = await collectUrlsFromSitemaps();
  console.log(`[INFO] Total URL produk unik dari sitemap: ${urls.length}`);

  let processed = 0;
  const seenIds = new Set();
  const items = [];

  const built = await runPool(urls, CONCURRENCY, async (url) => {
    try {
      const html = await fetchTextWithRetry(url);
      processed++;
      if (processed % 100 === 0 || processed === urls.length) {
        console.log(`[PROGRESS] ${processed}/${urls.length} halaman diproses`);
      }
      if (!html) return null;
      return buildXmlItemFromHtml(url, html);
    } catch (err) {
      processed++;
      console.warn(`[WARN] Gagal memproses ${url}: ${err.message}`);
      return null;
    }
  });

  for (const entry of built) {
    if (!entry || seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    items.push(entry.xml);
  }

  const rss = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">',
    "  <channel>",
    `    <title>${escapeXml(BRAND_NAME)} - Google Shopping Feed</title>`,
    `    <link>${escapeXml(SITE_URL)}</link>`,
    `    <description>Katalog produk resmi ${escapeXml(BRAND_NAME)} Jepara. Kebijakan pengiriman: ${escapeXml(SHIPPING_POLICY_URL)} | Kebijakan pengembalian: ${escapeXml(RETURN_POLICY_URL)}</description>`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");

  for (const outPath of OUTPUT_PATHS) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rss, "utf8");
    console.log(`[OK] Feed ditulis: ${outPath} (${items.length} produk)`);
  }
}

main().catch((err) => {
  console.error("[ERROR]", err);
  process.exit(1);
});
