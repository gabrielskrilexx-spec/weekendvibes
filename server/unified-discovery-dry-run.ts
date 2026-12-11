import { load, type Cheerio } from "cheerio";
import { eq } from "drizzle-orm";
import { monitoredBrands as monitoredBrandsTable } from "../drizzle/schema";
import { getDb, listIndexableVenueCatalogForTest, listEvents } from "./db";

export const UNIFIED_DISCOVERY_TIMEOUT_MS = 20_000;
export const UNIFIED_DISCOVERY_CONCURRENCY = 3;
export const UNIFIED_DISCOVERY_MAX_LINKS_PER_SOURCE = 24;

export const UNIFIED_DISCOVERY_SOURCES = [
  { sourceKey: "public:ihoje", name: "iHoje", city: "Santos", url: "https://ihoje.com/santos/eventos/", eventPattern: /\/events\//i },
  { sourceKey: "public:ihoje", name: "iHoje", city: "Guarujá", url: "https://ihoje.com/eventos?city=Guaruj%C3%A1&q=guaruj%C3%A1", eventPattern: /\/events\//i },
  { sourceKey: "public:ondecompraringresso", name: "Onde Comprar Ingresso", city: "Guarujá", url: "https://ondecompraringresso.com.br/eventos/sp/guaruja/", eventPattern: /\/evento\//i },
  { sourceKey: "public:ondecompraringresso", name: "Onde Comprar Ingresso", city: "Santos", url: "https://ondecompraringresso.com.br/eventos/sp/santos/", eventPattern: /\/evento\//i },
] as const;

const MONTHS: Record<string, number> = {
  janeiro: 0, jan: 0, fevereiro: 1, fev: 1, marco: 2, março: 2, mar: 2,
  abril: 3, abr: 3, maio: 4, mai: 4, junho: 5, jun: 5, julho: 6, jul: 6,
  agosto: 7, ago: 7, setembro: 8, set: 8, outubro: 9, out: 9, novembro: 10,
  nov: 10, dezembro: 11, dez: 11,
};
const ALLOWED_GENRE_PATTERNS: Array<[string, RegExp]> = [
  ["funk", /\bfunk\b/i],
  ["trap", /\btrap\b/i],
  ["rap", /\brap\b|hip[ -]?hop/i],
  ["eletrônica", /eletr(?:ô|o)nica|electronic|\bhouse\b|techno|trance|edm|deep house|afro house|tech house|dj set/i],
];
const TICKETING_HOSTS = /(^|\.)?(ingresse\.com|articket\.com\.br|sympla\.com\.br|zig\.tickets|weticket\.com\.br|quero2ingressos\.com\.br)$/i;
const TRACKING_PARAMS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "gclid", "fbclid"]);

type SourceConfig = (typeof UNIFIED_DISCOVERY_SOURCES)[number];
export type UnifiedDiscoveryCandidate = {
  sourceKey: string;
  sourceName: string;
  title: string;
  eventDate: string | null;
  startTime: string | null;
  city: "Santos" | "Guarujá" | null;
  venue: string | null;
  genreEvidence: string[];
  ticketUrl: string | null;
  sourceUrl: string;
  imageUrl: string | null;
  price: string | null;
  availability: "available" | "sold_out" | "no_listings" | "unknown";
  confidence: "high" | "medium" | "low";
  evidenceLayer: string[];
  status?: "eligible" | "duplicate" | "outsideTargetVenue" | "invalidStructuredEvent";
  matchedEventId?: number;
  matchedBrand?: string;
  rejectionReason?: string;
};

export type UnifiedDiscoveryTelemetryStatus = "read_ok" | "403_blocked" | "404_obsolete" | "timeout" | "healthy_empty";

export type UnifiedDiscoveryCounters = {
  read: number;
  eligible: number;
  duplicate: number;
  outsideTargetVenue: number;
  invalidStructuredEvent: number;
  discardedByDateOrTime: number;
  discardedByGenre: number;
  ticketUrlFound: number;
};

export type UnifiedDiscoverySourceReport = {
  sourceKey: string;
  sourceName: string;
  listUrl: string;
  httpStatus: number | null;
  telemetryStatus: UnifiedDiscoveryTelemetryStatus;
  counters: UnifiedDiscoveryCounters;
  candidates: UnifiedDiscoveryCandidate[];
  errors: string[];
  durationMs: number;
};

export type UnifiedDiscoveryReport = {
  dryRun: true;
  generatedAt: string;
  sources: UnifiedDiscoverySourceReport[];
  candidates: UnifiedDiscoveryCandidate[];
  dbEventsScanned: number;
  writes: 0;
};

type ExistingEvent = {
  id: number;
  title: string;
  eventDate: Date | string;
  city: string;
  locationName: string | null;
  sourceUrl: string | null;
};

type MonitoredBrandForDryRun = { name: string; cities: string[]; matchTerms: string[]; isActive?: number };

function cleanText(value: string | null | undefined) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function canonicalizeDiscoveryUrl(raw: string, baseUrl: string) {
  try {
    const url = new URL(raw, baseUrl);
    const keys: string[] = [];
    url.searchParams.forEach((_value, key) => keys.push(key));
    for (const key of keys) if (TRACKING_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
    url.hash = "";
    return url.toString();
  } catch {
    return raw;
  }
}

function extractMeta($: ReturnType<typeof load>, name: string) {
  return cleanText($(`meta[property="${name}"], meta[name="${name}"]`).first().attr("content"));
}

function parsePrice(text: string) {
  const match = text.match(/R\$\s?[\d.]+(?:,\d{2})?/i);
  return match?.[0] ?? null;
}

function parseAvailability(text: string): UnifiedDiscoveryCandidate["availability"] {
  if (/esgotad|sold.?out|vendas encerradas/i.test(text)) return "sold_out";
  if (/sem convites|sem ingressos|0 disponíveis|0 disponiveis|registre interesse/i.test(text)) return "no_listings";
  if (/a partir de|comprar ingresso|ver ingressos|ingressos à venda|ingressos a venda|disponível/i.test(text)) return "available";
  return "unknown";
}

function parseDate(text: string, now = new Date()) {
  const match = text.match(/\b(\d{1,2})\s*(?:de\s+)?([a-zçã.]+)(?:\s+de\s+|\s+)(20\d{2})?\b/i);
  if (!match) return null;
  const month = MONTHS[match[2].toLowerCase().replace(/\.$/, "")];
  if (month === undefined) return null;
  let year = match[3] ? Number(match[3]) : now.getFullYear();
  const candidate = new Date(year, month, Number(match[1]), 12, 0, 0, 0);
  if (!match[3] && candidate.getTime() < new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) year += 1;
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(Number(match[1])).padStart(2, "0")}`;
}

function parseTime(text: string) {
  const match = text.match(/\b([01]?\d|2[0-3])(?:h(?:\s*([0-5]\d))?|:([0-5]\d))\b/i);
  return match ? `${String(Number(match[1])).padStart(2, "0")}:${match[2] ?? match[3] ?? "00"}` : null;
}

function normalizeSearch(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function venueFromText(text: string) {
  const normalized = normalizeSearch(text);
  const catalog = listIndexableVenueCatalogForTest();
  const match = catalog.find(item => item.aliases.some(alias => normalized.includes(normalizeSearch(alias))));
  return match?.canonicalName ?? null;
}

function genreEvidenceFromText(text: string) {
  return ALLOWED_GENRE_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([genre]) => genre);
}

function eventTitleFromAnchor($: ReturnType<typeof load>, anchor: Cheerio<any>) {
  const heading = cleanText(anchor.find("h1,h2,h3,h4,h5,strong").first().text());
  if (heading) return heading;
  return cleanText(anchor.attr("aria-label") || anchor.find("img").first().attr("alt") || anchor.text()).split(" · ")[0].trim();
}

function eventContext($: ReturnType<typeof load>, anchor: Cheerio<any>) {
  return cleanText(anchor.text()).slice(0, 1800);
}

function eventImageFromAnchor($: ReturnType<typeof load>, anchor: Cheerio<any>) {
  const image = anchor.find("img").first();
  return image.attr("src") || image.attr("data-src") || image.attr("data-lazy-src") || null;
}

function sourceEventLinks($: ReturnType<typeof load>, source: SourceConfig) {
  const seen = new Set<string>();
  const links: Array<{ href: string; anchor: Cheerio<any> }> = [];
  $("a[href]").each((_, element) => {
    const anchor = $(element);
    const href = canonicalizeDiscoveryUrl(String(anchor.attr("href")), source.url);
    if (!source.eventPattern.test(href) || href === source.url || seen.has(href)) return;
    seen.add(href);
    links.push({ href, anchor });
  });
  return links.slice(0, UNIFIED_DISCOVERY_MAX_LINKS_PER_SOURCE);
}

export function parseUnifiedDiscoveryPage(html: string, source: SourceConfig, now = new Date()): UnifiedDiscoveryCandidate[] {
  const $ = load(html);
  const pageTitle = extractMeta($, "og:title") || cleanText($("title").text());
  const pageImage = extractMeta($, "og:image") || null;
  return sourceEventLinks($, source).map(({ href, anchor }) => {
    const context = `${eventTitleFromAnchor($, anchor)} ${eventContext($, anchor)}`;
    const title = eventTitleFromAnchor($, anchor) || pageTitle || "Evento sem título";
    const venue = venueFromText(context);
    const genreEvidence = genreEvidenceFromText(context);
    const city = source.city;
    const eventDate = parseDate(context, now);
    const startTime = parseTime(context);
    const ticketLinks = anchor.closest("article, li, [class*='card'], [class*='event']").find("a[href]").toArray().map((element: any) => canonicalizeDiscoveryUrl(String($(element).attr("href")), href)).filter((link: string) => { try { return TICKETING_HOSTS.test(new URL(link).hostname); } catch { return false; } });
    const availability = parseAvailability(context);
    const evidenceLayer = ["visible_html"];
    if (pageTitle) evidenceLayer.push("og:title_or_title");
    if (pageImage) evidenceLayer.push("og:image");
    return {
      sourceKey: source.sourceKey,
      sourceName: source.name,
      title,
      eventDate,
      startTime,
      city,
      venue,
      genreEvidence,
      ticketUrl: ticketLinks[0] ?? null,
      sourceUrl: href,
      imageUrl: eventImageFromAnchor($, anchor) || pageImage,
      price: parsePrice(context),
      availability,
      confidence: venue && eventDate && genreEvidence.length ? "high" : eventDate || genreEvidence.length ? "medium" : "low",
      evidenceLayer,
    } satisfies UnifiedDiscoveryCandidate;
  });
}

function normalizedTitle(value: string) {
  return normalizeSearch(value).replace(/[^a-z0-9]+/g, " ").trim();
}

export function matchUnifiedCandidateToExistingEvent(candidate: UnifiedDiscoveryCandidate, events: ExistingEvent[]) {
  if (!candidate.eventDate || !candidate.city) return null;
  const title = normalizedTitle(candidate.title);
  const exactSource = events.find(event => event.sourceUrl && canonicalizeDiscoveryUrl(event.sourceUrl, event.sourceUrl) === canonicalizeDiscoveryUrl(candidate.ticketUrl || candidate.sourceUrl, candidate.sourceUrl));
  if (exactSource) return exactSource;
  return events.find(event => {
    const sameCity = normalizeSearch(event.city) === normalizeSearch(candidate.city!);
    const sameDate = new Date(event.eventDate).toISOString().slice(0, 10) === candidate.eventDate;
    const eventTitle = normalizedTitle(event.title);
    const words = title.split(" ").filter(word => word.length >= 4);
    const titleMatch = words.length > 0 && words.filter(word => eventTitle.includes(word)).length >= Math.min(2, words.length);
    const venueMatch = candidate.venue && normalizeSearch(`${event.locationName ?? ""}`).includes(normalizeSearch(candidate.venue));
    return sameCity && sameDate && (titleMatch || venueMatch);
  }) ?? null;
}

function trackedBrandFromText(text: string, city: string, brands: readonly MonitoredBrandForDryRun[]) {
  const normalized = normalizeSearch(text);
  return brands.find(brand => brand.isActive !== 0 && brand.cities.some(item => normalizeSearch(item) === normalizeSearch(city)) && brand.matchTerms.some(term => normalized.includes(normalizeSearch(term)))) ?? null;
}

function classifyCandidate(candidate: UnifiedDiscoveryCandidate, now: Date, brands: readonly MonitoredBrandForDryRun[]) {
  const matchedBrand = trackedBrandFromText(`${candidate.title} ${candidate.sourceUrl}`, candidate.city ?? "", brands);
  if (matchedBrand) candidate.matchedBrand = matchedBrand.name;
  const startsAt = candidate.eventDate && candidate.startTime ? new Date(`${candidate.eventDate}T${candidate.startTime}:00-03:00`) : null;
  if (!candidate.title || !candidate.eventDate || !candidate.startTime || !candidate.city || candidate.genreEvidence.length === 0 || !startsAt || !Number.isFinite(startsAt.getTime()) || startsAt.getTime() <= now.getTime()) {
    candidate.status = "invalidStructuredEvent";
    candidate.rejectionReason = startsAt && startsAt.getTime() <= now.getTime() ? "past_event" : "missing_future_date_time_city_or_explicit_allowed_genre";
    return candidate;
  }
  if (!candidate.venue && !matchedBrand) {
    candidate.status = "outsideTargetVenue";
    candidate.rejectionReason = "venue_not_in_official_allowlist";
    return candidate;
  }
  candidate.status = "eligible";
  delete candidate.rejectionReason;
  return candidate;
}

async function fetchText(url: string, signal?: AbortSignal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UNIFIED_DISCOVERY_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: "text/html,application/xhtml+xml", "user-agent": "WeekendVibes/1.0 (regional-discovery-dry-run)" } });
    return { status: response.status, url: response.url, html: await response.text() };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

function extractOfficialTicketUrl(html: string, baseUrl: string) {
  const $ = load(html);
  const links = $("a[href]").toArray().map((element: any) => canonicalizeDiscoveryUrl(String($(element).attr("href")), baseUrl));
  return links.find(link => {
    try { return TICKETING_HOSTS.test(new URL(link).hostname); } catch { return false; }
  }) ?? null;
}

async function enrichCandidate(candidate: UnifiedDiscoveryCandidate, fetcher: (url: string, signal?: AbortSignal) => Promise<{ status: number; url: string; html: string }>, signal?: AbortSignal) {
  try {
    const response = await fetcher(candidate.sourceUrl, signal);
    if (response.status >= 400) return candidate;
    const $ = load(response.html);
    const visible = cleanText($("body").text());
    return {
      ...candidate,
      eventDate: candidate.eventDate || parseDate(visible),
      startTime: candidate.startTime || parseTime(visible),
      ticketUrl: extractOfficialTicketUrl(response.html, candidate.sourceUrl) || candidate.ticketUrl,
      imageUrl: candidate.imageUrl?.startsWith("http") ? candidate.imageUrl : extractMeta($, "og:image") || candidate.imageUrl,
      price: candidate.price || parsePrice(visible),
      availability: candidate.availability === "unknown" ? parseAvailability(visible) : candidate.availability,
      evidenceLayer: Array.from(new Set([...candidate.evidenceLayer, "event_detail_html"])),
    };
  } catch {
    return candidate;
  }
}

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, operation: (item: T) => Promise<R>) {
  const results: R[] = [];
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await operation(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

export async function runUnifiedDiscoveryDryRun(options: { signal?: AbortSignal; now?: Date; fetcher?: (url: string, signal?: AbortSignal) => Promise<{ status: number; url: string; html: string }>; existingEvents?: ExistingEvent[]; monitoredBrands?: MonitoredBrandForDryRun[] } = {}): Promise<UnifiedDiscoveryReport> {
  const now = options.now ?? new Date();
  const fetcher = options.fetcher ?? fetchText;
  const existingEvents = options.existingEvents ?? await listEvents({ failIfUnavailable: true, size: 100 });
  const monitoredBrands = options.monitoredBrands ?? await (async () => {
    const db = await getDb();
    if (!db) return [];
    return db.select({ name: monitoredBrandsTable.name, cities: monitoredBrandsTable.cities, matchTerms: monitoredBrandsTable.matchTerms, isActive: monitoredBrandsTable.isActive }).from(monitoredBrandsTable).where(eq(monitoredBrandsTable.isActive, 1));
  })();
  const reports = await mapWithConcurrency(UNIFIED_DISCOVERY_SOURCES, 3, async source => {
    const started = Date.now();
    const counters: UnifiedDiscoveryCounters = { read: 0, eligible: 0, duplicate: 0, outsideTargetVenue: 0, invalidStructuredEvent: 0, discardedByDateOrTime: 0, discardedByGenre: 0, ticketUrlFound: 0 };
    try {
      const response = await fetcher(source.url, options.signal);
      if (response.status >= 400) {
        const telemetryStatus: UnifiedDiscoveryTelemetryStatus = response.status === 403 ? "403_blocked" : response.status === 404 ? "404_obsolete" : "read_ok";
        return { sourceKey: source.sourceKey, sourceName: source.name, listUrl: source.url, httpStatus: response.status, telemetryStatus, counters, candidates: [], errors: [`upstream_http_${response.status}`], durationMs: Date.now() - started };
      }
      const parsed = parseUnifiedDiscoveryPage(response.html, source, now).map(candidate => classifyCandidate(candidate, now, monitoredBrands));
      counters.read = parsed.length;
      const enrichmentCandidates = parsed.filter(candidate => candidate.status === "eligible" || (candidate.venue && candidate.genreEvidence.length > 0));
      const enriched = await mapWithConcurrency(enrichmentCandidates, UNIFIED_DISCOVERY_CONCURRENCY, candidate => enrichCandidate(candidate, fetcher, options.signal));
      const enrichedByUrl = new Map(enriched.map(candidate => [candidate.sourceUrl, candidate]));
      const finalCandidates = parsed.map(candidate => {
        const enrichedCandidate = enrichedByUrl.get(candidate.sourceUrl);
        return enrichedCandidate ? classifyCandidate(enrichedCandidate, now, monitoredBrands) : candidate;
      });
      for (const candidate of finalCandidates) {
        if (candidate.ticketUrl) counters.ticketUrlFound += 1;
        if (candidate.status === "outsideTargetVenue") counters.outsideTargetVenue += 1;
        if (candidate.status === "invalidStructuredEvent") {
          counters.invalidStructuredEvent += 1;
          if (candidate.rejectionReason === "past_event" || !candidate.eventDate || !candidate.startTime) counters.discardedByDateOrTime += 1;
          if (candidate.genreEvidence.length === 0) counters.discardedByGenre += 1;
        }
      }
      for (const candidate of finalCandidates.filter(item => item.status === "eligible")) {
        const duplicate = matchUnifiedCandidateToExistingEvent(candidate, existingEvents);
        if (duplicate) {
          candidate.status = "duplicate";
          candidate.matchedEventId = duplicate.id;
          counters.duplicate += 1;
        } else counters.eligible += 1;
      }
      const telemetryStatus: UnifiedDiscoveryTelemetryStatus = finalCandidates.some(candidate => candidate.status === "eligible" || candidate.status === "duplicate") ? "read_ok" : "healthy_empty";
      return { sourceKey: source.sourceKey, sourceName: source.name, listUrl: source.url, httpStatus: response.status, telemetryStatus, counters, candidates: finalCandidates, errors: [], durationMs: Date.now() - started };
    } catch (error) {
      const message = error instanceof Error && error.name === "AbortError" ? "timeout" : "fetch_failed";
      const telemetryStatus: UnifiedDiscoveryTelemetryStatus = message === "timeout" ? "timeout" : "healthy_empty";
      return { sourceKey: source.sourceKey, sourceName: source.name, listUrl: source.url, httpStatus: null, telemetryStatus, counters, candidates: [], errors: [message], durationMs: Date.now() - started };
    }
  });
  return { dryRun: true, generatedAt: new Date().toISOString(), sources: reports, candidates: reports.flatMap(report => report.candidates), dbEventsScanned: existingEvents.length, writes: 0 };
}
