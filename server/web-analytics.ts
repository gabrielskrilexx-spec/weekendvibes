import type { Request, Response } from "express";
import { recordEngagementEvent, recordSiteVisit } from "./db";

const ALLOWED_EVENTS = new Set(["page_view", "pwa_install", "push_enabled", "push_disabled", "offline_enter", "offline_exit", "event_share_clicked", "ticket_cta_clicked"]);
const SAFE_PATH = /^\/[A-Za-z0-9/_~.:-]{0,220}$/;
const SAFE_SESSION = /^[A-Za-z0-9_-]{16,96}$/;
const asString = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : undefined;

export function webAnalyticsHandler(req: Request, res: Response) {
  const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
  const event = typeof body.event === "string" ? body.event : "";
  const candidatePath = typeof body.path === "string" ? body.path : "/";
  if (!ALLOWED_EVENTS.has(event) || !SAFE_PATH.test(candidatePath)) return res.status(400).json({ ok: false, error: "INVALID_ANALYTICS_EVENT" });
  const sessionId = asString(body.sessionId, 96);
  const source = asString(body.attributionSource ?? body.source, 80)?.toLowerCase();
  if (event === "page_view" || event === "ticket_cta_clicked") {
    if (sessionId && SAFE_SESSION.test(sessionId) && source === "instagram") {
      void recordSiteVisit({ eventType: event === "page_view" ? "page_view" : "ticket_click", sessionId, source, medium: asString(body.medium, 80), campaign: asString(body.campaign, 160), referrer: asString(body.referrer, 1000), path: candidatePath, eventId: typeof body.eventId === "number" ? body.eventId : undefined }).catch(error => console.warn("[WebAnalytics] site visit persistence failed", error));
    }
  }
  if (event === "event_share_clicked" || event === "ticket_cta_clicked") {
    void recordEngagementEvent({ eventType: event, eventId: typeof body.eventId === "number" ? body.eventId : undefined, venueSlug: typeof body.venueSlug === "string" ? body.venueSlug : undefined, channel: body.channel === "native" || body.channel === "clipboard" ? body.channel : undefined, source: body.source === "card" || body.source === "detail" || body.source === "mobile_bar" ? body.source : undefined });
  }
  console.info("[WebAnalytics]", JSON.stringify({ event, path: candidatePath, at: new Date().toISOString() }));
  res.setHeader("Cache-Control", "no-store");
  return res.status(202).json({ ok: true });
}
