-- APÊ 22: official Instagram profile and monitored-brand association.
-- Idempotent seed; does not touch events or ingestion history.
INSERT INTO "monitoredBrands" ("slug", "name", "cities", "platforms", "matchTerms", "isActive", "updatedAt")
VALUES (
  'ape-22',
  'APÊ 22',
  ARRAY['Santos','Guarujá'],
  ARRAY['Instagram','WeTicket'],
  ARRAY['APÊ 22','APE 22','APÊ22','APE22','ape22afesta','@ape22afesta'],
  1,
  now()
)
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name",
  "cities" = EXCLUDED."cities",
  "platforms" = EXCLUDED."platforms",
  "matchTerms" = EXCLUDED."matchTerms",
  "isActive" = 1,
  "updatedAt" = now();

INSERT INTO "ingestionSources" ("sourceKey", "name", "kind", "handle", "url", "isEnabled", "priority", "frequencyMinutes", "p95LatencyThresholdMs")
VALUES ('instagram:ape22afesta', 'APÊ 22', 'instagram', 'ape22afesta', 'https://www.instagram.com/ape22afesta/', 1, 50, 10080, 20000)
ON CONFLICT ("sourceKey") DO UPDATE SET
  "name" = EXCLUDED."name",
  "kind" = EXCLUDED."kind",
  "handle" = EXCLUDED."handle",
  "url" = EXCLUDED."url",
  "isEnabled" = 1,
  "priority" = EXCLUDED."priority",
  "frequencyMinutes" = EXCLUDED."frequencyMinutes",
  "p95LatencyThresholdMs" = EXCLUDED."p95LatencyThresholdMs",
  "updatedAt" = now();
