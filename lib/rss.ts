import { XMLParser } from "fast-xml-parser";
import { type Article, type Source } from "./api";

// Direct RSS/Atom fetching for when the backend API is unreachable.
// Native apps are not subject to CORS, so feeds can be fetched straight
// from the publishers. Mirrors the ingestion rules of the sahafa-api repo.

const FEED_TIMEOUT_MS = 8000;
const CONCURRENCY = 10;
const MAX_ITEMS_PER_FEED = 15;
// Cap how many feeds we hit in one refresh; sampled round-robin per region.
const MAX_FEEDS = 30;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  // Some feeds put numbers/booleans in text nodes; keep everything as strings.
  parseTagValue: false,
  parseAttributeValue: false,
});

/** Coerce a parsed XML node (string | { "#text": ... } | undefined) to a string. */
function text(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "object" && "#text" in (node as Record<string, unknown>)) {
    return text((node as Record<string, unknown>)["#text"]);
  }
  return "";
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripHtml(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/** Resolve the article link from RSS (<link>text</link>) or Atom (<link href=.../>). */
function itemLink(item: Record<string, unknown>): string {
  const link = item.link;
  if (typeof link === "string") return link.trim();
  const links = Array.isArray(link) ? link : link != null ? [link] : [];
  let fallback = "";
  for (const l of links) {
    if (typeof l === "string") return l.trim();
    if (typeof l === "object" && l != null) {
      const obj = l as Record<string, unknown>;
      const href = typeof obj["@_href"] === "string" ? (obj["@_href"] as string).trim() : "";
      if (!href) continue;
      if (obj["@_rel"] === "alternate" || obj["@_rel"] == null) return href;
      if (!fallback) fallback = href;
    }
  }
  if (fallback) return fallback;
  // Last resort: some feeds only provide a guid permalink.
  const guid = text(item.guid);
  return /^https?:\/\//.test(guid) ? guid : "";
}

function itemDate(item: Record<string, unknown>): Date | null {
  const raw =
    text(item.pubDate) || text(item.published) || text(item.updated) || text(item["dc:date"]);
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
}

function itemDescription(item: Record<string, unknown>): string | null {
  const raw =
    text(item.description) ||
    text(item.summary) ||
    text(item["content:encoded"]) ||
    text(item.content);
  const clean = stripHtml(raw).slice(0, 500);
  return clean || null;
}

function itemImage(item: Record<string, unknown>): string | null {
  const enclosures = ([] as unknown[]).concat(item.enclosure ?? []);
  for (const e of enclosures) {
    const obj = e as Record<string, unknown>;
    const url = typeof obj?.["@_url"] === "string" ? (obj["@_url"] as string) : "";
    const type = typeof obj?.["@_type"] === "string" ? (obj["@_type"] as string) : "";
    if (url && (type.startsWith("image/") || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url))) {
      return url;
    }
  }
  for (const key of ["media:content", "media:thumbnail"]) {
    const nodes = ([] as unknown[]).concat(item[key] ?? []);
    for (const n of nodes) {
      const url = (n as Record<string, unknown>)?.["@_url"];
      if (typeof url === "string" && url) return url;
    }
  }
  const html = text(item["content:encoded"]) || text(item.description) || text(item.content);
  const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return m ? decodeEntities(m[1]) : null;
}

/** Extract the item list from RSS 2.0, Atom, or RDF (RSS 1.0) documents. */
function feedItems(doc: Record<string, unknown>): Record<string, unknown>[] {
  const rss = doc.rss as Record<string, unknown> | undefined;
  const channel = rss?.channel as Record<string, unknown> | undefined;
  const atom = doc.feed as Record<string, unknown> | undefined;
  const rdf = doc["rdf:RDF"] as Record<string, unknown> | undefined;
  const items = channel?.item ?? atom?.entry ?? rdf?.item ?? [];
  return ([] as unknown[]).concat(items).filter(Boolean) as Record<string, unknown>[];
}

export async function fetchFeed(source: Source): Promise<Article[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  try {
    // Android blocks cleartext HTTP by default; all these hosts support HTTPS.
    const url = source.url.replace(/^http:\/\//, "https://");
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Sahafa/1.0)" },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const doc = parser.parse(xml) as Record<string, unknown>;

    const articles: Article[] = [];
    for (const item of feedItems(doc).slice(0, MAX_ITEMS_PER_FEED)) {
      const title = stripHtml(text(item.title));
      const link = itemLink(item);
      const date = itemDate(item);
      if (!title || !link || !date) continue;
      articles.push({
        id: link,
        title,
        url: link,
        description: itemDescription(item),
        summary: null,
        image_url: itemImage(item),
        source_name: source.name,
        source_region: source.region,
        source_country: source.country,
        category: source.category,
        published_at: date.toISOString(),
      });
    }
    return articles;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Round-robin across regions so a capped sample stays geographically diverse. */
export function sampleSources(sources: Source[], max: number): Source[] {
  if (sources.length <= max) return sources;
  const byRegion = new Map<string, Source[]>();
  for (const s of sources) {
    const list = byRegion.get(s.region) ?? [];
    list.push(s);
    byRegion.set(s.region, list);
  }
  const buckets = [...byRegion.values()];
  const picked: Source[] = [];
  for (let i = 0; picked.length < max; i++) {
    let added = false;
    for (const bucket of buckets) {
      if (i < bucket.length && picked.length < max) {
        picked.push(bucket[i]);
        added = true;
      }
    }
    if (!added) break;
  }
  return picked;
}

export async function fetchFeedsDirect(sources: Source[]): Promise<Article[]> {
  const queue = sampleSources(sources, MAX_FEEDS);
  const results: Article[][] = [];
  let index = 0;

  async function worker() {
    while (index < queue.length) {
      const source = queue[index++];
      results.push(await fetchFeed(source));
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker())
  );

  const seen = new Set<string>();
  const merged: Article[] = [];
  for (const article of results.flat()) {
    if (seen.has(article.url)) continue;
    seen.add(article.url);
    merged.push(article);
  }
  merged.sort(
    (a, b) => new Date(b.published_at).getTime() - new Date(a.published_at).getTime()
  );
  return merged;
}
