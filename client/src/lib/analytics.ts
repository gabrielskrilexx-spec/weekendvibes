export type WebAnalyticsEvent = "page_view" | "pwa_install" | "push_enabled" | "push_disabled" | "offline_enter" | "offline_exit" | "event_share_clicked" | "ticket_cta_clicked";
export type InstagramAttribution = { source: "instagram"; medium?: string; campaign?: string; referrer?: string };

const ALLOWED_EVENTS = new Set<WebAnalyticsEvent>(["page_view", "pwa_install", "push_enabled", "push_disabled", "offline_enter", "offline_exit", "event_share_clicked", "ticket_cta_clicked"]);
const ATTRIBUTION_KEY = "weekendvibes:instagram-attribution";
const SESSION_KEY = "weekendvibes:analytics-session";
const clean = (value: string | null, max: number) => value?.trim().slice(0, max) || undefined;

export function parseInstagramAttribution(url: string | URL, referrer = ""): InstagramAttribution | null {
  try {
    const parsed = new URL(url.toString(), "https://weekendvibes.local");
    const source = clean(parsed.searchParams.get("utm_source"), 80)?.toLowerCase();
    let isInstagram = source === "instagram";
    if (referrer) {
      try { isInstagram ||= ["instagram.com", "www.instagram.com", "l.instagram.com"].includes(new URL(referrer).hostname.toLowerCase()); } catch { /* malformed referrer is ignored */ }
    }
    if (!isInstagram) return null;
    return { source: "instagram", medium: clean(parsed.searchParams.get("utm_medium"), 80), campaign: clean(parsed.searchParams.get("utm_campaign"), 160), referrer: clean(referrer, 1000) };
  } catch { return null; }
}

function storageGet(key: string) { try { return window.sessionStorage.getItem(key); } catch { return null; } }
function storageSet(key: string, value: string) { try { window.sessionStorage.setItem(key, value); } catch { /* storage is optional */ } }
function createSessionId() {
  try { if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID(); } catch { /* fallback */ }
  return `wv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

export function getAnalyticsSessionId() {
  if (typeof window === "undefined") return undefined;
  const current = storageGet(SESSION_KEY);
  if (current && /^[A-Za-z0-9_-]{16,96}$/.test(current)) return current;
  const next = createSessionId().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 96);
  storageSet(SESSION_KEY, next);
  return next;
}

export function captureInstagramAttribution(): InstagramAttribution | null {
  if (typeof window === "undefined") return null;
  const existing = storageGet(ATTRIBUTION_KEY);
  if (existing) { try { return JSON.parse(existing) as InstagramAttribution; } catch { /* recapture */ } }
  const attribution = parseInstagramAttribution(window.location.href, document.referrer);
  if (attribution) storageSet(ATTRIBUTION_KEY, JSON.stringify(attribution));
  return attribution;
}

export function getStoredInstagramAttribution(): InstagramAttribution | null {
  if (typeof window === "undefined") return null;
  const raw = storageGet(ATTRIBUTION_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw) as InstagramAttribution; } catch { return null; }
}

function send(payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  try {
    const blob = new Blob([body], { type: "application/json" });
    if (navigator.sendBeacon?.("/api/analytics", blob)) return;
    void fetch("/api/analytics", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => undefined);
  } catch { /* best effort */ }
}

export function trackWebAnalytics(event: WebAnalyticsEvent, pathname?: string) {
  if (typeof window === "undefined" || !ALLOWED_EVENTS.has(event)) return;
  const candidate = pathname ?? window.location.pathname;
  const safePath = /^\/[A-Za-z0-9/_~.:-]{0,220}$/.test(candidate) ? candidate : "/";
  const attribution = getStoredInstagramAttribution();
  send({ event, path: safePath, sessionId: getAnalyticsSessionId(), ...(attribution ? { attributionSource: attribution.source, medium: attribution.medium, campaign: attribution.campaign, referrer: attribution.referrer } : {}) });
}

export function trackEngagement(input: { eventType: "event_share_clicked" | "ticket_cta_clicked"; eventId?: number; venueSlug?: string; channel?: "native" | "clipboard"; source?: "card" | "detail" | "mobile_bar" }) {
  if (typeof window === "undefined") return;
  const attribution = getStoredInstagramAttribution();
  send({ event: input.eventType, path: window.location.pathname, sessionId: getAnalyticsSessionId(), ...input, ...(attribution ? { attributionSource: attribution.source, medium: attribution.medium, campaign: attribution.campaign, referrer: attribution.referrer } : {}) });
}
