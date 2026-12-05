-- Lightweight, additive attribution table. It stores no user-identifying data.
CREATE TABLE IF NOT EXISTS "siteVisits" (
  "id" serial PRIMARY KEY,
  "eventType" varchar(32) NOT NULL,
  "sessionId" varchar(96) NOT NULL,
  "source" varchar(80),
  "medium" varchar(80),
  "campaign" varchar(160),
  "referrer" varchar(1000),
  "path" varchar(220),
  "eventId" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "siteVisits_session_pageview_unique"
  ON "siteVisits" ("sessionId") WHERE "eventType" = 'page_view';
CREATE INDEX IF NOT EXISTS "siteVisits_source_created_idx"
  ON "siteVisits" ("source", "createdAt");
CREATE INDEX IF NOT EXISTS "siteVisits_event_created_idx"
  ON "siteVisits" ("eventId", "createdAt");
