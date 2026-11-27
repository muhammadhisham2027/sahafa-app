// Default to the production API so release builds work even when
// EXPO_PUBLIC_API_URL isn't set at build time. Override it locally
// (e.g. EXPO_PUBLIC_API_URL=http://localhost:3000) for development.
import { SOURCES } from "./sources";
import { fetchFeedsDirect } from "./rss";

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://sahafa-api-eight.vercel.app";

export type Article = {
  id: string;
  title: string;
  url: string;
  description: string | null;
  summary: string | null;
  image_url: string | null;
  source_name: string;
  source_region: string;
  source_country?: string;
  category: string;
  published_at: string;
};

export type Source = {
  name: string;
  url: string;
  region: string;
  country: string;
  category: string;
};

export type DateFilter = "all" | "today" | "week" | "month";

export type NewsletterIssue = {
  date: string;
  articles: Article[];
};

type ArticleParams = {
  region?: string;
  country?: string;
  category?: string;
  date?: DateFilter;
  sources?: string[];
  page?: number;
};

const PAGE_SIZE = 30;

// Circuit breaker: after a backend failure, go straight to the RSS
// fallback for a while instead of paying the failed-request latency
// on every page load.
let backendDownUntil = 0;
const BACKEND_RETRY_MS = 5 * 60 * 1000;
const BACKEND_TIMEOUT_MS = 8000;

function backendFetch(path: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKEND_TIMEOUT_MS);
  return fetch(`${API_URL}${path}`, { signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

export async function fetchArticles(
  params: ArticleParams
): Promise<{ articles: Article[]; total: number }> {
  if (Date.now() >= backendDownUntil) {
    try {
      const query = new URLSearchParams();
      if (params.region && params.region !== "All") query.set("region", params.region);
      if (params.country && params.country !== "All") query.set("country", params.country);
      if (params.category && params.category !== "All") query.set("category", params.category);
      if (params.date && params.date !== "all") query.set("date", params.date);
      if (params.sources && params.sources.length > 0) query.set("sources", params.sources.join(","));
      if (params.page) query.set("page", String(params.page));

      const res = await backendFetch(`/api/articles?${query}`);
      if (!res.ok) throw new Error("Failed to fetch articles");
      const data = await res.json();
      if (!Array.isArray(data.articles)) throw new Error("Bad articles payload");
      return data;
    } catch {
      backendDownUntil = Date.now() + BACKEND_RETRY_MS;
    }
  }
  // Backend unreachable or broken — fetch the RSS feeds directly.
  return fetchArticlesDirect(params);
}

// ── Direct-from-RSS fallback ─────────────────────────────────
// The backend is only an RSS aggregator; when it's down the app fetches
// the same feeds itself. Results are cached in memory so pagination and
// quick filter changes don't refetch every feed.

let directCache: { key: string; articles: Article[]; at: number } | null = null;
const DIRECT_CACHE_TTL_MS = 10 * 60 * 1000;

function dateCutoffMs(date: DateFilter | undefined): number {
  const day = 24 * 60 * 60 * 1000;
  if (date === "today") return day;
  if (date === "month") return 30 * day;
  // Backend defaults to the last 7 days to keep the feed fresh.
  return 7 * day;
}

async function fetchArticlesDirect(
  params: ArticleParams
): Promise<{ articles: Article[]; total: number }> {
  const selected = params.sources && params.sources.length > 0 ? new Set(params.sources) : null;
  const wanted = SOURCES.filter(
    (s) =>
      (!params.region || params.region === "All" || s.region === params.region) &&
      (!params.country || params.country === "All" || s.country === params.country) &&
      (!params.category || params.category === "All" || s.category === params.category) &&
      (!selected || selected.has(s.name))
  );

  const key = JSON.stringify([
    params.region ?? "All",
    params.country ?? "All",
    params.category ?? "All",
    params.date ?? "all",
    params.sources ? [...params.sources].sort() : null,
  ]);

  let all: Article[];
  if (directCache && directCache.key === key && Date.now() - directCache.at < DIRECT_CACHE_TTL_MS) {
    all = directCache.articles;
  } else {
    const cutoff = Date.now() - dateCutoffMs(params.date);
    all = (await fetchFeedsDirect(wanted)).filter(
      (a) => new Date(a.published_at).getTime() >= cutoff
    );
    if (all.length === 0) throw new Error("Failed to fetch articles");
    directCache = { key, articles: all, at: Date.now() };
  }

  const page = params.page ?? 1;
  return { articles: all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: all.length };
}

// Mirrors the backend's curated trending source list.
const TRENDING_SOURCES = new Set([
  "TechCrunch", "The Verge", "Wired", "Ars Technica", "MIT Tech Review",
  "VentureBeat", "BBC Technology", "Reuters Tech", "The Guardian Tech",
  "Engadget", "MENAbytes", "Rest of World", "TechCabal", "Sifted",
]);

export async function fetchTrending(): Promise<Article[]> {
  if (Date.now() >= backendDownUntil) {
    try {
      const res = await backendFetch("/api/trending");
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.articles) && data.articles.length > 0) return data.articles;
      }
    } catch {}
  }

  // Fallback: derive trending from the direct-RSS cache (populated by the
  // feed, which loads before this section renders).
  if (!directCache) return [];
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  return directCache.articles
    .filter(
      (a) =>
        TRENDING_SOURCES.has(a.source_name) &&
        new Date(a.published_at).getTime() >= cutoff
    )
    .slice(0, 15);
}

export async function fetchSources(): Promise<Source[]> {
  try {
    const res = await backendFetch("/api/sources");
    if (!res.ok) throw new Error("Failed to fetch sources");
    const data = await res.json();
    if (!Array.isArray(data.sources)) throw new Error("Bad sources payload");
    return data.sources;
  } catch {
    return SOURCES;
  }
}

export async function fetchNewsletterArchive(): Promise<NewsletterIssue[]> {
  const res = await fetch(`${API_URL}/api/newsletter/archive`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.issues ?? [];
}

export async function subscribe(email: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/subscribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) {
    const data = await res.json();
    throw new Error(data.error ?? "Subscribe failed");
  }
}
