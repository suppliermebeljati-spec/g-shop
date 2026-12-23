/**
 * Google Shopping Feed Generator - Sultan Klasik Furniture
 * Sumber: https://www.furnituresultan.com/
 * Fitur:
 * - Mengambil gambar HD (w1200-rw) dari JSON-LD Product / .pdp-gallery (BUKAN thumbnail s72-c)
 * - Mengambil deskripsi utuh dari .pdp-lead / JSON-LD Product
 * - Memperbaiki judul dobel kata
 * - Menyertakan label pengiriman & pengembalian custom furniture
 * - Sinkronisasi otomatis ke docs/feed.xml & feed.xml
 */

import fs from "node:fs";
import path from "node:path";

const SITE_URL = "https://www.furnituresultan.com";
const FEED_ENDPOINT = `${SITE_URL}/feeds/posts/default?alt=json&max-results=150`;
const BRAND_NAME = "Sultan Klasik Furniture";
const CURRENCY = "IDR";
const SHIPPING_POLICY_URL = `${SITE_URL}/p/kebijakan-pengiriman.html`;
const RETURN_POLICY_URL = `${SITE_URL}/p/kebijakan-pengembalian-dan-pengembalian.html`;

const OUTPUT_PATHS = [
  path.resolve("docs/feed.xml"),
  path.resolve("feed.xml"),
];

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
  let clean = url.trim();
  clean = clean.replace(/^http:\/\//i, "https://");
  clean = clean.replace(/https?:\/\/pintu\.furnituresultan\.com/i, SITE_URL);
  clean = clean.replace(/https?:\/\/furnituresultan\.com/i, SITE_URL);
  clean = clean.replace(/\?m=1\b/i, "");
  clean = clean.replace(/&m=1\b/i, "");
  return clean;
}

function upgradeBloggerImageToHD(url = "") {
  if (!url) return "";
  let clean = url.trim().replace(/^http:\/\//i, "https://");
  // Abaikan URL kosong atau data URI
  if (clean.startsWith("data:")) return "";
  // Ubah ukuran thumbnail blogger (s72-c, w480-rw, w800-rw, s320, dll) ke w1200-rw
  clean = clean.replace(
    /\/(?:s\d+(?:-c|-rw)?|w\d+(?:-h\d+)?(?:-rw|-c)?)\//i,
    "/w1200-rw/"
  );
  return clean;
}

function cleanDuplicateTitle(title = "") {
  let t = stripHtml(title);
  // Hilangkan pengulangan frasa "Pintu Utama ... Pintu Utama"
  t = t.replace(
    /\b(Pintu Utama)\b(.*?)\b\1\b/i,
    "$1$2"
  );
  // Hilangkan pengulangan 2 kata identik berurutan
  t = t.replace(/\b(\w+(?:\s+\w+)?)\s+\1\b/gi, "$1");
  return t.replace(/\s+/g, " ").trim();
}

function extractJsonLdProduct(html = "") {
  const regex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && parsed["@type"] === "Product") return parsed;
      if (Array.isArray(parsed?.["@graph"])) {
        const prod = parsed["@graph"].find((n) => n && n["@type"] === "Product");
        if (prod) return prod;
      }
    } catch (_) {
      // Abaikan JSON-LD rusak
    }
  }
  return null;
}

function extractMainProductImage(html = "", jsonLdProduct = null) {
  // Prioritas 1: image dari JSON-LD Product (paling akurat & HD)
  if (jsonLdProduct?.image) {
    const imgs = Array.isArray(jsonLdProduct.image)
      ? jsonLdProduct.image
      : [jsonLdProduct.image];
    const firstValid = imgs.find(
      (u) => typeof u === "string" && u.trim().startsWith("http")
    );
    if (firstValid) return upgradeBloggerImageToHD(firstValid);
  }

  // Prioritas 2: <img> pertama di dalam .pdp-gallery
  const galleryMatch = html.match(
    /<div[^>]*class=["'][^"']*pdp-gallery[^"']*["'][^>]*>[\s\S]*?<img[^>]+src=["']([^"']+)["']/i
  );
  if (galleryMatch?.[1]) {
    return upgradeBloggerImageToHD(galleryMatch[1]);
  }

  // Prioritas 3: <img> pertama di dalam konten artikel (bukan avatar/icon)
  const imgMatch = html.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i);
  if (imgMatch?.[1] && !/icon|logo|avatar/i.test(imgMatch[1])) {
    return upgradeBloggerImageToHD(imgMatch[1]);
  }

  return "";
}

function extractCleanDescription(html = "", jsonLdProduct = null, title = "") {
  // Prioritas 1: Paragraf .pdp-lead (paling lengkap & tidak terpotong)
  const leadMatch = html.match(
    /<p[^>]*class=["'][^"']*pdp-lead[^"']*["'][^>]*>([\s\S]*?)<\/p>/i
  );
  if (leadMatch?.[1]) {
    const text = stripHtml(leadMatch[1]);
    if (text.length >= 40) return text.slice(0, 4900);
  }

  // Prioritas 2: description dari JSON-LD Product
  if (jsonLdProduct?.description) {
    const text = stripHtml(jsonLdProduct.description);
    if (text.length >= 40) return text.slice(0, 4900);
  }

  // Prioritas 3: Teks bersih dari HTML
  const fallback = stripHtml(html);
  if (fallback.length >= 40) return fallback.slice(0, 4900);

  return `${title} - Produk furnitur berkualitas langsung dari pengrajin Jepara, ${BRAND_NAME}. Info pengiriman: ${SHIPPING_POLICY_URL} | Info pengembalian: ${RETURN_POLICY_URL}`;
}

function extractPrice(html = "", jsonLdProduct = null) {
  const offer = Array.isArray(jsonLdProduct?.offers)
    ? jsonLdProduct.offers[0]
    : jsonLdProduct?.offers;

  if (offer?.price) {
    const num = Number(String(offer.price).replace(/[^\d.]/g, ""));
    if (!Number.isNaN(num) && num > 0) return `${Math.round(num)} ${CURRENCY}`;
  }

  // Fallback cari dari tabel spesifikasi HTML (contoh: Rp 77.500.000)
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
  const slug = url.split("/").pop()?.replace(/\.html$/i, "") || "ITEM";
  return `SKF-${slug.slice(0, 20).toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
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

async function fetchAllEntries() {
  const allEntries = [];
  let startIndex = 1;
  const maxResults = 150;

  while (true) {
    const url = `${SITE_URL}/feeds/posts/default?alt=json&max-results=${maxResults}&start-index=${startIndex}`;
    console.log(`[FETCH] ${url}`);
    const resp = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (!resp.ok) {
      throw new Error(`Gagal mengambil feed Blogger: HTTP ${resp.status}`);
    }
    const json = await resp.json();
    const entries = json?.feed?.entry || [];
    if (entries.length === 0) break;
    allEntries.push(...entries);
    if (entries.length < maxResults) break;
    startIndex += maxResults;
  }

  return allEntries;
}

function buildXmlItem(entry) {
  const rawTitle = entry?.title?.$t || "";
  const linkObj = (entry?.link || []).find((l) => l.rel === "alternate");
  const link = normalizeUrl(linkObj?.href || "");
  if (!link || /\/p\/|\/search\/label\//i.test(link)) return null;

  const contentHtml = entry?.content?.$t || entry?.summary?.$t || "";
  const jsonLdProduct = extractJsonLdProduct(contentHtml);

  const title = cleanDuplicateTitle(jsonLdProduct?.name || rawTitle);
  if (!title) return null;

  // Ambil gambar HD dari konten/JSON-LD (TIDAK pakai entry.media$thumbnail)
  const imageLink = extractMainProductImage(contentHtml, jsonLdProduct);
  if (!imageLink) return null;

  const price = extractPrice(contentHtml, jsonLdProduct);
  if (!price) return null;

  const id = extractSku(contentHtml, jsonLdProduct, link);
  const description = extractCleanDescription(contentHtml, jsonLdProduct, title);
  const availability = extractAvailability(contentHtml, jsonLdProduct);
  const material =
    jsonLdProduct?.material ||
    extractTableSpec(contentHtml, "Material(?:\\s+Utama)?") ||
    "";
  const color =
    jsonLdProduct?.color || extractTableSpec(contentHtml, "Warna") || "";
  const category =
    jsonLdProduct?.category ||
    (entry?.category || []).map((c) => c.term).join(", ");
  const productType = detectProductType(title, category);

  const lines = [
    "    <item>",
    `      <g:id>${escapeXml(id)}</g:id>`,
    `      <g:title>${escapeXml(title.slice(0, 150))}</g:title>`,
    `      <g:description>${escapeXml(description)}</g:description>`,
    `      <g:link>${escapeXml(link)}</g:link>`,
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

  return lines.join("\n");
}

async function main() {
  const entries = await fetchAllEntries();
  console.log(`[INFO] Total postingan ditemukan: ${entries.length}`);

  const items = [];
  const seenIds = new Set();

  for (const entry of entries) {
    const xmlItem = buildXmlItem(entry);
    if (!xmlItem) continue;
    const idMatch = xmlItem.match(/<g:id>([^<]+)<\/g:id>/);
    const itemId = idMatch ? idMatch[1] : "";
    if (itemId && seenIds.has(itemId)) continue;
    if (itemId) seenIds.add(itemId);
    items.push(xmlItem);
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
