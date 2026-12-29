/**
 * Google Shopping Feed Generator - Sultan Klasik Furniture (Optimized for GMC)
 * Sumber: Sitemap XML & feed fallback https://www.furnituresultan.com/
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SITE_URL = "https://www.furnituresultan.com";
const SITEMAP_SEEDS = [
  `${SITE_URL}/sitemap.xml`,
  `${SITE_URL}/sitemap-pages.xml`,
  `${SITE_URL}/feeds/posts/default?alt=rss&max-results=500`,
];

const BRAND_NAME = "Sultan Klasik Furniture";
const CURRENCY = "IDR";
const SHIPPING_POLICY_URL = `${SITE_URL}/p/kebijakan-pengiriman.html`;
const RETURN_POLICY_URL = `${SITE_URL}/p/kebijakan-pengembalian-dan-pengembalian.html`;

const OUTPUT_PATHS = [
  path.resolve("docs/feed.xml"),
  path.resolve("feed.xml"),
];

const CONCURRENCY = Number(process.env.CONCURRENCY || 6);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 25000);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 4);
const MAX_SITEMAP_DEPTH = 4;
const FALLBACK_PRICE_IDR = Number(process.env.FALLBACK_PRICE_IDR || 0); // Opsional: isi >0 jika ingin fallback harga RFQ
const INCLUDE_SHIPPING_XML = process.env.INCLUDE_SHIPPING_XML !== "false";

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
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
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
  clean = clean.replace(/https?:\/\/(?:pintu\.)?furnituresultan\.com/i, SITE_URL);
  clean = clean.replace(/([?&])m=1(&|$)/i, (_, p1, p2) => (p2 ? p1 : ""));
  clean = clean.replace(/[?&]$/, "");
  try {
    const u = new URL(clean);
    u.hash = "";
    return u.toString();
  } catch {
    return clean;
  }
}

function upgradeBloggerImageToHD(url = "") {
  if (!url) return "";
  let clean = decodeXmlEntities(url).trim().replace(/^http:\/\//i, "https://");
  if (!clean.startsWith("https://") || clean.startsWith("data:")) return "";
  // Hindari SVG/ikon kecil
  if (/\.(svg|ico)(\?|$)/i.test(clean)) return "";
  clean = clean.replace(
    /\/(?:s\d+(?:-c|-rw)?|w\d+(?:-h\d+)?(?:-rw|-c)?|h\d+(?:-w\d+)?(?:-rw|-c)?)\//i,
    "/w1200-rw/"
  );
  return clean;
}

function cleanDuplicateTitle(title = "") {
  let t = stripHtml(title)
    .replace(/\s*[-|–—]\s*Sultan Klasik Furniture.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  // Hapus pengulangan frasa identik bersebelahan (2-5 kata)
  t = t.replace(/\b((?:\w+\s+){1,4}\w+)\s+\1\b/gi, "$1");
  return t.trim();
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
          Accept: "application/xml,text/xml,application/rss+xml,text/html,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
        },
        redirect: "follow",
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (resp.status === 404 || resp.status === 410) return null;
      if (resp.status === 429 || resp.status >= 500) {
        throw new Error(`HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      return await resp.text();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        const jitter = Math.floor(Math.random() * 250);
        await sleep(500 * 2 ** (attempt - 1) + jitter);
      }
    }
  }
  throw new Error(`Gagal fetch ${url}: ${lastErr?.message || lastErr}`);
}

function extractLocTags(xml = "") {
  const locs = [];
  const patterns = [
    /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi,
    /<link\b[^>]*>([^<]+)<\/link>/gi,
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(xml)) !== null) {
      const normalized = normalizeUrl(match[1]);
      if (normalized) locs.push(normalized);
    }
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
      p.startsWith("/feeds/") ||
      p.includes("sitemap") ||
      /\.(xml|jpg|jpeg|png|webp|gif|pdf|css|js|json)$/i.test(p)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function collectUrlsFromSitemaps() {
  const visited = new Set();
  const productUrls = new Set();
  const queue = SITEMAP_SEEDS.map((u) => ({ url: normalizeUrl(u), depth: 0 }));

  while (queue.length > 0) {
    const { url, depth } = queue.shift();
    if (!url || visited.has(url) || depth > MAX_SITEMAP_DEPTH) continue;
    visited.add(url);

    console.log(`[SITEMAP] ${url}`);
    let body = null;
    try {
      body = await fetchTextWithRetry(url, 2);
    } catch (err) {
      console.warn(`[WARN] Lewati sitemap ${url}: ${err.message}`);
      continue;
    }
    if (!body) continue;

    const locs = extractLocTags(body);
    const isIndex = /<sitemapindex\b/i.test(body);

    for (const loc of locs) {
      if (isIndex || /sitemap.*\.xml(\?|$)|\/feeds\//i.test(loc)) {
        if (!visited.has(loc)) {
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
  const candidates = [
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1],
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1],
    html.match(/<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i)?.[1],
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.split("|")[0],
  ];
  for (const raw of candidates) {
    const t = stripHtml(raw || "");
    if (t) return t;
  }
  return "";
}

function extractJsonLdProduct(html = "") {
  const regex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (stack.length > 0) {
        const node = stack.shift();
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node["@graph"])) stack.push(...node["@graph"]);
        const t = node["@type"];
        if (t === "Product" || (Array.isArray(t) && t.includes("Product"))) {
          return node;
        }
      }
    } catch {
      // Abaikan JSON-LD tidak valid
    }
  }
  return null;
}

function extractMainProductImage(html = "", jsonLdProduct = null) {
  const candidates = [];

  if (jsonLdProduct?.image) {
    const imgs = Array.isArray(jsonLdProduct.image)
      ? jsonLdProduct.image
      : [jsonLdProduct.image];
    for (const item of imgs) {
      candidates.push(typeof item === "string" ? item : item?.url || "");
    }
  }

  const galleryMatch = html.match(
    /<(?:div|section)[^>]*class=["'][^"']*pdp-gallery[^"']*["'][^>]*>[\s\S]*?<img[^>]+(?:data-src|data-lazy-src|src)=["']([^"']+)["']/i
  );
  if (galleryMatch?.[1]) candidates.push(galleryMatch[1]);

  const metaMatches = [
    html.match(/<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i)?.[1],
    html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i)?.[1],
  ];
  candidates.push(...metaMatches.filter(Boolean));

  for (const imgRegex of [
    /<img[^>]+data-src=["'](https?:\/\/[^"']+)["']/gi,
    /<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi,
  ]) {
    let m;
    while ((m = imgRegex.exec(html)) !== null) {
      if (!/logo|icon|avatar|sprite|banner-ads|pixel|tracking/i.test(m[1])) {
        candidates.push(m[1]);
      }
    }
  }

  for (const raw of candidates) {
    const hd = upgradeBloggerImageToHD(raw);
    if (hd) return hd;
  }
  return "";
}

function extractCleanDescription(html = "", jsonLdProduct = null, title = "", specs = {}) {
  const lead = html.match(
    /<p[^>]*class=["'][^"']*pdp-lead[^"']*["'][^>]*>([\s\S]*?)<\/p>/i
  )?.[1];
  const metaDesc = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i
  )?.[1];

  const rawDesc =
    (lead && stripHtml(lead).length >= 30 ? stripHtml(lead) : "") ||
    (jsonLdProduct?.description && stripHtml(jsonLdProduct.description).length >= 30
      ? stripHtml(jsonLdProduct.description)
      : "") ||
    (metaDesc ? stripHtml(metaDesc) : "");

  const specParts = [];
  if (specs.material) specParts.push(`Material: ${specs.material}`);
  if (specs.color) specParts.push(`Finishing: ${specs.color}`);

  const base =
    rawDesc ||
    `${title} - Furnitur kayu solid khas Jepara dari ${BRAND_NAME}.`;
  const suffix = specParts.length ? ` (${specParts.join(", ")})` : "";
  const policy = ` Pengiriman: ${SHIPPING_POLICY_URL} | Pengembalian: ${RETURN_POLICY_URL}`;

  return `${base}${suffix}.${policy}`.replace(/\.\./g, ".").slice(0, 4900);
}

function parseRupiahNumber(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  const s = String(raw).trim();
  // Format Indonesia: 12.500.000 atau 12.500.000,00
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
    return Math.round(Number(s.split(",")[0].replace(/\./g, "")));
  }
  const digits = s.replace(/[^\d]/g, "");
  const n = Number(digits);
  return Number.isFinite(n) && n >= 1000 ? Math.round(n) : 0;
}

function extractPrice(html = "", jsonLdProduct = null) {
  const offersRaw = jsonLdProduct?.offers;
  const offer = Array.isArray(offersRaw)
    ? offersRaw[0]
    : offersRaw?.priceSpecification || offersRaw;

  const ldPrice = parseRupiahNumber(offer?.price ?? offer?.lowPrice);
  if (ldPrice > 0) return `${ldPrice} ${CURRENCY}`;

  const microPrice = html.match(
    /itemprop=["']price["'][^>]*content=["']([^"']+)["']/i
  )?.[1];
  const parsedMicro = parseRupiahNumber(microPrice);
  if (parsedMicro > 0) return `${parsedMicro} ${CURRENCY}`;

  const rpMatches = [...html.matchAll(/(?:Rp\.?|IDR)\s*([\d.,]+)/gi)];
  for (const m of rpMatches) {
    const val = parseRupiahNumber(m[1]);
    if (val >= 10000) return `${val} ${CURRENCY}`;
  }

  if (FALLBACK_PRICE_IDR > 0) return `${Math.round(FALLBACK_PRICE_IDR)} ${CURRENCY}`;
  return "";
}

function extractAvailability(html = "", jsonLdProduct = null) {
  const offersRaw = jsonLdProduct?.offers;
  const offer = Array.isArray(offersRaw) ? offersRaw[0] : offersRaw;
  const avail = String(offer?.availability || "").toLowerCase();

  if (avail.includes("outofstock")) return "out of stock";
  if (avail.includes("preorder") || avail.includes("backorder")) return "preorder";
  if (avail.includes("instock")) return "in stock";
  if (/pre-?order|custom\s+ukuran|14.{1,8}30\s+hari/i.test(html)) return "preorder";
  return "in stock";
}

function extractSku(html = "", jsonLdProduct = null, url = "") {
  if (jsonLdProduct?.sku) return String(jsonLdProduct.sku).trim().slice(0, 50);
  const skuMatch = html.match(/\b(SKF-[A-Z0-9-]+)\b/i);
  if (skuMatch?.[1]) return skuMatch[1].toUpperCase().slice(0, 50);

  const hash = crypto.createHash("sha1").update(url).digest("hex").slice(0, 8).toUpperCase();
  const slug =
    url
      .split("/")
      .pop()
      ?.replace(/\.html$/i, "")
      .replace(/[^a-z0-9]+/gi, "-")
      .slice(0, 16)
      .toUpperCase() || "ITEM";
  return `SKF-${slug}-${hash}`.slice(0, 50);
}

function extractTableSpec(html = "", labelRegex) {
  const rowRegex = new RegExp(
    `<tr[^>]*>[\\s\\S]*?<t[hd][^>]*>[^<]*${labelRegex}[^<]*<\\/t[hd]>[\\s\\S]*?<td[^>]*>([\\s\\S]*?)<\\/td>`,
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

function buildXmlItemFromHtml(url, html, stats) {
  const jsonLdProduct = extractJsonLdProduct(html);
  const rawTitle = jsonLdProduct?.name || extractTitleFromHtml(html);
  const title = cleanDuplicateTitle(rawTitle);
  if (!title) {
    stats.skippedNoTitle++;
    return null;
  }

  const imageLink = extractMainProductImage(html, jsonLdProduct);
  if (!imageLink) {
    stats.skippedNoImage++;
    return null;
  }

  const price = extractPrice(html, jsonLdProduct);
  if (!price) {
    stats.skippedNoPrice++;
    return null;
  }

  const id = extractSku(html, jsonLdProduct, url);
  const availability = extractAvailability(html, jsonLdProduct);
  const material =
    jsonLdProduct?.material || extractTableSpec(html, "Material(?:\\s+Utama)?|Bahan") || "";
  const color =
    jsonLdProduct?.color || extractTableSpec(html, "Warna|Finishing") || "";
  const description = extractCleanDescription(html, jsonLdProduct, title, {
    material,
    color,
  });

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
    `      <g:google_product_category>994</g:google_product_category>`,
  ];

  if (material) lines.push(`      <g:material>${escapeXml(material.slice(0, 200))}</g:material>`);
  if (color) lines.push(`      <g:color>${escapeXml(color.slice(0, 100))}</g:color>`);

  if (INCLUDE_SHIPPING_XML) {
    lines.push(
      "      <g:shipping>",
      "        <g:country>ID</g:country>",
      "        <g:service>Ekspedisi Khusus Mebel</g:service>",
      "        <g:price>0 IDR</g:price>",
      "      </g:shipping>"
    );
  }

  lines.push(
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
      const res = await worker(items[currentIndex], currentIndex);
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
  const stats = {
    fetchedOk: 0,
    fetchFailed: 0,
    skippedNoTitle: 0,
    skippedNoImage: 0,
    skippedNoPrice: 0,
    duplicates: 0,
  };

  const urls = await collectUrlsFromSitemaps();
  console.log(`[INFO] Total URL kandidat produk: ${urls.length}`);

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
      if (!html) {
        stats.fetchFailed++;
        return null;
      }
      stats.fetchedOk++;
      return buildXmlItemFromHtml(url, html, stats);
    } catch (err) {
      processed++;
      stats.fetchFailed++;
      console.warn(`[WARN] Gagal fetch ${url}: ${err.message}`);
      return null;
    }
  });

  for (const entry of built) {
    if (!entry) continue;
    if (seenIds.has(entry.id)) {
      stats.duplicates++;
      continue;
    }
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

  console.log("[SUMMARY]", JSON.stringify({ totalFeedItems: items.length, ...stats }));
}

main().catch((err) => {
  console.error("[ERROR]", err);
  process.exit(1);
});
