import { sql } from "drizzle-orm";
import { index, integer, pgTable, serial, text, timestamp, varchar, uniqueIndex } from "drizzle-orm/pg-core";

/** PostgreSQL text-backed enum helper. The literal union remains available to TypeScript. */
const enumText = <T extends string>(name: string, values: readonly T[]) =>
  text(name).$type<T>();

/**
 * Core user table backing auth flow.
 * Extend this file with additional tables as your product grows.
 * Columns use camelCase to match both database fields and generated types.
 */
export const users = pgTable("users", {
  /**
   * Surrogate primary key. Auto-incremented numeric value managed by the database.
   * Use this for relations between tables.
   */
  id: serial("id").primaryKey(),
  /** Manus OAuth identifier (openId) returned from the OAuth callback. Unique per user. */
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  role: enumText("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

/** One-time administrative links; only a SHA-256 digest is persisted. */
export const adminMagicLinks = pgTable("adminMagicLinks", {
  id: serial("id").primaryKey(),
  tokenHash: varchar("tokenHash", { length: 64 }).notNull().unique(),
  openId: varchar("openId", { length: 160 }).notNull(),
  expiresAt: timestamp("expiresAt").notNull(),
  usedAt: timestamp("usedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  activeTokenIdx: index("adminMagicLinks_active_token_idx").on(table.tokenHash, table.expiresAt, table.usedAt),
  expiryIdx: index("adminMagicLinks_expiry_idx").on(table.expiresAt),
}));

export type AdminMagicLink = typeof adminMagicLinks.$inferSelect;
export type InsertAdminMagicLink = typeof adminMagicLinks.$inferInsert;

export const appSettings = pgTable("appSettings", {
  key: varchar("key", { length: 120 }).primaryKey(),
  value: varchar("value", { length: 255 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export type AppSetting = typeof appSettings.$inferSelect;
export type InsertAppSetting = typeof appSettings.$inferInsert;

/** Dynamic producer/brand matching rules used during public ticketing ingestion. */
export const monitoredBrands = pgTable("monitoredBrands", {
  id: serial("id").primaryKey(),
  slug: varchar("slug", { length: 160 }).notNull().unique(),
  name: varchar("name", { length: 160 }).notNull(),
  cities: text("cities").array().default(sql`'{}'::text[]`).notNull(),
  platforms: text("platforms").array().default(sql`'{}'::text[]`).notNull(),
  matchTerms: text("matchTerms").array().default(sql`'{}'::text[]`).notNull(),
  isActive: integer("isActive").default(1).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
}, table => ({
  activeIdx: index("monitoredBrands_active_idx").on(table.isActive),
}));

export type MonitoredBrand = typeof monitoredBrands.$inferSelect;
export type InsertMonitoredBrand = typeof monitoredBrands.$inferInsert;

export const heartbeatExecutionEvents = pgTable("heartbeatExecutionEvents", {
  id: varchar("id", { length: 128 }).primaryKey(),
  heartbeatExecutionId: varchar("heartbeatExecutionId", { length: 160 }).notNull(),
  eventType: enumText("eventType", ["started", "step", "log", "alert", "completed", "failed", "timeout"]).notNull(),
  sequence: integer("sequence").notNull(),
  timestamp: timestamp("timestamp").defaultNow().notNull(),
  durationMs: integer("durationMs"),
  status: varchar("status", { length: 64 }),
  message: text("message"),
  metadataJson: text("metadataJson"),
}, table => ({
  executionSequenceIdx: index("heartbeatExecutionEvents_execution_sequence_idx").on(table.heartbeatExecutionId, table.sequence),
  executionTimestampIdx: index("heartbeatExecutionEvents_execution_timestamp_idx").on(table.heartbeatExecutionId, table.timestamp),
}));

export type HeartbeatExecutionEvent = typeof heartbeatExecutionEvents.$inferSelect;
export type InsertHeartbeatExecutionEvent = typeof heartbeatExecutionEvents.$inferInsert;

export const exportAlertEvaluationSnapshots = pgTable("exportAlertEvaluationSnapshots", {
  id: serial("id").primaryKey(),
  environment: enumText("environment", ["development", "preview", "production"]).notNull(),
  windowStartedAt: timestamp("windowStartedAt").notNull(),
  windowEndedAt: timestamp("windowEndedAt").notNull(),
  queueSize: integer("queueSize").notNull(),
  previousQueueSize: integer("previousQueueSize").notNull(),
  queueGrowth: integer("queueGrowth").notNull(),
  expiredLeases: integer("expiredLeases").notNull(),
  orphanedJobs: integer("orphanedJobs").notNull(),
  growthThreshold: integer("growthThreshold").notNull(),
  minimumQueueSize: integer("minimumQueueSize").notNull(),
  consecutiveWindows: integer("consecutiveWindows").notNull(),
  severity: enumText("severity", ["INFO", "WARNING", "CRITICAL"]).notNull(),
  decision: enumText("decision", ["NO_ALERT", "ALERT_CREATED", "DEDUPLICATED"]).notNull(),
  evaluatedByOpenId: varchar("evaluatedByOpenId", { length: 160 }).notNull(),
  heartbeatExecutionId: varchar("heartbeatExecutionId", { length: 160 }),
  evaluatedAt: timestamp("evaluatedAt").defaultNow().notNull(),
}, table => ({
  environmentTimeIdx: index("exportAlertEvaluationSnapshots_env_time_idx").on(table.environment, table.evaluatedAt),
  decisionTimeIdx: index("exportAlertEvaluationSnapshots_decision_time_idx").on(table.decision, table.evaluatedAt),
  heartbeatTimeIdx: index("exportAlertEvaluationSnapshots_heartbeat_time_idx").on(table.heartbeatExecutionId, table.evaluatedAt),
}));

export type ExportAlertEvaluationSnapshot = typeof exportAlertEvaluationSnapshots.$inferSelect;
export type InsertExportAlertEvaluationSnapshot = typeof exportAlertEvaluationSnapshots.$inferInsert;

export const exportJobsAlertSettingsAudit = pgTable("exportJobsAlertSettingsAudit", {
  id: serial("id").primaryKey(),
  environment: enumText("environment", ["development", "preview", "production"]).notNull(),
  previousValue: text("previousValue").notNull(),
  nextValue: text("nextValue").notNull(),
  changedByOpenId: varchar("changedByOpenId", { length: 160 }).notNull(),
  changedAt: timestamp("changedAt").defaultNow().notNull(),
}, (table) => ({
  environmentChangedAtIdx: index("export_jobs_alert_settings_audit_env_time_idx").on(table.environment, table.changedAt),
  changedByIdx: index("export_jobs_alert_settings_audit_actor_idx").on(table.changedByOpenId, table.changedAt),
}));

export type ExportJobsAlertSettingsAudit = typeof exportJobsAlertSettingsAudit.$inferSelect;
export type InsertExportJobsAlertSettingsAudit = typeof exportJobsAlertSettingsAudit.$inferInsert;

export const events = pgTable("events", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  slug: varchar("slug", { length: 255 }).notNull().unique(),
  description: text("description"),
  eventDate: timestamp("eventDate").notNull(),
  endDate: timestamp("endDate"),
  locationName: varchar("locationName", { length: 255 }).notNull(),
  address: varchar("address", { length: 500 }),
  neighborhood: varchar("neighborhood", { length: 160 }),
  formattedAddress: varchar("formattedAddress", { length: 500 }),
  city: varchar("city", { length: 100 }).notNull(),
  category: enumText("category", ["show", "balada", "evento_musical"]).notNull(),
  genre: varchar("genre", { length: 80 }),
  priceCents: integer("priceCents").default(0).notNull(),
  priceNote: varchar("priceNote", { length: 255 }),
  ticketStatus: enumText("ticketStatus", ["available", "sold_out", "unknown"]).default("unknown").notNull(),
  sourceUrl: varchar("sourceUrl", { length: 1000 }),
  sourceType: varchar("sourceType", { length: 64 }),
  imageUrl: varchar("imageUrl", { length: 1000 }),
  latitude: varchar("latitude", { length: 32 }),
  longitude: varchar("longitude", { length: 32 }),
  locationPrecision: varchar("locationPrecision", { length: 24 }).default("exact").notNull(),
  sourceHash: varchar("sourceHash", { length: 64 }).unique(),
  isPublished: integer("isPublished").default(1).notNull(),
  isArchived: integer("isArchived").default(0).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
}, table => ({
  publishedDateIdx: index("events_published_archived_date_idx").on(table.isPublished, table.isArchived, table.eventDate),
}));

export type Event = typeof events.$inferSelect;
export type InsertEvent = typeof events.$inferInsert;

/** Immutable snapshots captured when a public ticketing price or lot changes. */
export const eventPriceHistory = pgTable("eventPriceHistory", {
  id: serial("id").primaryKey(),
  eventId: integer("eventId").notNull(),
  priceCents: integer("priceCents").notNull(),
  priceNote: varchar("priceNote", { length: 255 }),
  sourceUrl: varchar("sourceUrl", { length: 1000 }),
  capturedAt: timestamp("capturedAt").defaultNow().notNull(),
}, table => ({
  eventCapturedIdx: index("eventPriceHistory_event_captured_idx").on(table.eventId, table.capturedAt),
}));

export type EventPriceHistory = typeof eventPriceHistory.$inferSelect;
export type InsertEventPriceHistory = typeof eventPriceHistory.$inferInsert;

export const manualReviewEvents = pgTable("manualReviewEvents", {
  id: serial("id").primaryKey(),
  sourceUrl: varchar("sourceUrl", { length: 1000 }),
  sourceType: varchar("sourceType", { length: 64 }),
  title: varchar("title", { length: 255 }).notNull(),
  summary: text("summary"),
  eventDate: timestamp("eventDate"),
  endDate: timestamp("endDate"),
  locationName: varchar("locationName", { length: 255 }),
  address: varchar("address", { length: 500 }),
  city: varchar("city", { length: 100 }),
  category: enumText("category", ["show", "balada", "evento_musical"]),
  genre: varchar("genre", { length: 80 }),
  priceCents: integer("priceCents"),
  imageUrl: varchar("imageUrl", { length: 1000 }),
  rawText: text("rawText"),
  reason: varchar("reason", { length: 160 }).notNull(),
  status: enumText("status", ["pending", "approved", "rejected", "expired"]).default("pending").notNull(),
  reviewedBy: varchar("reviewedBy", { length: 160 }),
  reviewedAt: timestamp("reviewedAt"),
  publishedEventId: integer("publishedEventId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
}, table => ({
  statusCreatedIdx: index("manualReviewEvents_status_created_idx").on(table.status, table.createdAt),
  sourceStatusIdx: index("manualReviewEvents_source_status_idx").on(table.sourceType, table.status),
  eventDateIdx: index("manualReviewEvents_event_date_idx").on(table.eventDate),
}));

export type ManualReviewEvent = typeof manualReviewEvents.$inferSelect;
export type InsertManualReviewEvent = typeof manualReviewEvents.$inferInsert;

export const manualReviewAuditLogs = pgTable("manualReviewAuditLogs", {
  id: serial("id").primaryKey(),
  manualReviewEventId: integer("manualReviewEventId").notNull(),
  action: enumText("action", ["edited", "approved", "rejected", "expired", "undone"]).notNull(),
  changedFieldsJson: text("changedFieldsJson").notNull(),
  beforeJson: text("beforeJson").notNull(),
  afterJson: text("afterJson").notNull(),
  changedByOpenId: varchar("changedByOpenId", { length: 160 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  eventCreatedIdx: index("manualReviewAuditLogs_event_created_idx").on(table.manualReviewEventId, table.createdAt),
  actorCreatedIdx: index("manualReviewAuditLogs_actor_created_idx").on(table.changedByOpenId, table.createdAt),
}));

export type ManualReviewAuditLog = typeof manualReviewAuditLogs.$inferSelect;
export type InsertManualReviewAuditLog = typeof manualReviewAuditLogs.$inferInsert;

export const operationalAlerts = pgTable("operationalAlerts", {
  id: serial("id").primaryKey(),
  integration: enumText("integration", ["meta", "public", "ocr", "openai", "pipeline"]).notNull(),
  severity: enumText("severity", ["INFO", "WARNING", "CRITICAL"]).default("WARNING").notNull(),
  alertType: varchar("alertType", { length: 80 }).default("operational").notNull(),
  slaMinutes: integer("slaMinutes").default(1440).notNull(),
  runId: varchar("runId", { length: 32 }),
  title: varchar("title", { length: 180 }).notNull(),
  message: text("message").notNull(),
  fingerprint: varchar("fingerprint", { length: 64 }).notNull().unique(),
  isResolved: integer("isResolved").default(0).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
}, table => ({
  resolvedCreatedIdx: index("operationalAlerts_resolved_created_idx").on(table.isResolved, table.createdAt),
}));

export type OperationalAlert = typeof operationalAlerts.$inferSelect;
export type InsertOperationalAlert = typeof operationalAlerts.$inferInsert;

export const eventFavorites = pgTable("eventFavorites", {
  id: serial("id").primaryKey(),
  userId: integer("userId").notNull(),
  eventId: integer("eventId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  userEventUnique: uniqueIndex("eventFavorites_user_event_unique").on(table.userId, table.eventId),
}));

export type EventFavorite = typeof eventFavorites.$inferSelect;
export type InsertEventFavorite = typeof eventFavorites.$inferInsert;

export const eventReminders = pgTable("eventReminders", {
  id: serial("id").primaryKey(),
  userId: integer("userId").notNull(),
  eventId: integer("eventId").notNull(),
  hoursBefore: integer("hoursBefore").default(24).notNull(),
  remindAt: timestamp("remindAt").notNull(),
  isActive: integer("isActive").default(1).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
}, table => ({
  userEventUnique: uniqueIndex("eventReminders_user_event_unique").on(table.userId, table.eventId),
}));

export type EventReminder = typeof eventReminders.$inferSelect;
export type InsertEventReminder = typeof eventReminders.$inferInsert;

export const ingestionRuns = pgTable("ingestionRuns", {
  id: serial("id").primaryKey(),
  routine: varchar("routine", { length: 64 }).notNull(),
  sourceKey: varchar("sourceKey", { length: 255 }),
  status: enumText("status", ["running", "succeeded", "failed", "partial"]).default("running").notNull(),
  importedCount: integer("importedCount").default(0).notNull(),
  failedCount: integer("failedCount").default(0).notNull(),
  durationMs: integer("duration_ms"),
  httpStatus: integer("httpStatus"),
  counts: text("counts"),
  details: text("details"),
  startedAt: timestamp("startedAt").defaultNow().notNull(),
  finishedAt: timestamp("finishedAt"),
}, table => ({
  routineStartedIdx: index("ingestionRuns_routine_started_idx").on(table.routine, table.startedAt),
  sourceStartedIdx: index("ingestionRuns_source_started_idx").on(table.sourceKey, table.startedAt),
}));

export type IngestionRun = typeof ingestionRuns.$inferSelect;
export type InsertIngestionRun = typeof ingestionRuns.$inferInsert;

export const ingestionStoryAuditLogs = pgTable("ingestionStoryAuditLogs", {
  id: serial("id").primaryKey(),
  storyId: varchar("storyId", { length: 500 }).notNull(),
  runId: integer("runId").notNull(),
  action: enumText("action", ["ocr_edit", "approval"]).notNull(),
  previousText: text("previousText"),
  nextText: text("nextText"),
  status: varchar("status", { length: 32 }),
  actorOpenId: varchar("actorOpenId", { length: 160 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  storyCreatedIdx: index("ingestionStoryAuditLogs_story_created_idx").on(table.storyId, table.createdAt),
}));

export type IngestionStoryAuditLog = typeof ingestionStoryAuditLogs.$inferSelect;
export type InsertIngestionStoryAuditLog = typeof ingestionStoryAuditLogs.$inferInsert;

export const ingestionPayloadCache = pgTable("ingestionPayloadCache", {
  id: serial("id").primaryKey(),
  cacheKey: varchar("cacheKey", { length: 255 }).notNull().unique(),
  sourceKey: varchar("sourceKey", { length: 120 }).notNull(),
  sourceUrl: varchar("sourceUrl", { length: 1000 }).notNull(),
  payload: text("payload").notNull(),
  latitude: varchar("latitude", { length: 32 }),
  longitude: varchar("longitude", { length: 32 }),
  lastGoodAt: timestamp("lastGoodAt").defaultNow().notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export type IngestionPayloadCache = typeof ingestionPayloadCache.$inferSelect;
export type InsertIngestionPayloadCache = typeof ingestionPayloadCache.$inferInsert;

export const geocodingJobs = pgTable("geocodingJobs", {
  id: serial("id").primaryKey(),
  eventId: integer("eventId").notNull().unique(),
  addressHash: varchar("addressHash", { length: 64 }).notNull(),
  status: enumText("status", ["pending", "processing", "succeeded", "failed"]).default("pending").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  provider: varchar("provider", { length: 64 }),
  confidence: varchar("confidence", { length: 32 }),
  lastError: text("lastError"),
  processedAt: timestamp("processedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export type GeocodingJob = typeof geocodingJobs.$inferSelect;
export type InsertGeocodingJob = typeof geocodingJobs.$inferInsert;

export const geocodingAuditLogs = pgTable("geocodingAuditLogs", {
  id: serial("id").primaryKey(),
  eventId: integer("eventId").notNull(),
  city: varchar("city", { length: 100 }).notNull(),
  rawAddress: varchar("rawAddress", { length: 500 }),
  normalizedAddress: varchar("normalizedAddress", { length: 500 }),
  status: enumText("status", ["invalid", "fallback", "rejected", "succeeded"]).notNull(),
  message: varchar("message", { length: 1000 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type GeocodingAuditLog = typeof geocodingAuditLogs.$inferSelect;
export type InsertGeocodingAuditLog = typeof geocodingAuditLogs.$inferInsert;

export const locationAliases = pgTable("locationAliases", {
  id: serial("id").primaryKey(),
  alias: varchar("alias", { length: 180 }).notNull().unique(),
  canonicalName: varchar("canonicalName", { length: 180 }).notNull(),
  city: varchar("city", { length: 100 }).notNull(),
  isActive: integer("isActive").default(1).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export type LocationAlias = typeof locationAliases.$inferSelect;
export type InsertLocationAlias = typeof locationAliases.$inferInsert;

export const ingestionSources = pgTable("ingestionSources", {
  id: serial("id").primaryKey(),
  sourceKey: varchar("sourceKey", { length: 120 }).notNull().unique(),
  name: varchar("name", { length: 180 }).notNull(),
  kind: enumText("kind", ["instagram", "public"]).notNull(),
  handle: varchar("handle", { length: 180 }),
  url: varchar("url", { length: 1000 }).notNull(),
  isEnabled: integer("isEnabled").default(1).notNull(),
  priority: integer("priority").default(50).notNull(),
  frequencyMinutes: integer("frequencyMinutes").default(10080).notNull(),
  p95LatencyThresholdMs: integer("p95LatencyThresholdMs").default(3000).notNull(),
  scheduleTaskUid: varchar("scheduleTaskUid", { length: 65 }),
  lastAttemptAt: timestamp("lastAttemptAt"),
  lastSuccessAt: timestamp("lastSuccessAt"),
  lastStatus: enumText("lastStatus", ["never", "succeeded", "failed", "skipped"]).default("never").notNull(),
  lastMessage: text("lastMessage"),
  lastExecutionFeedback: varchar("lastExecutionFeedback", { length: 1000 }),
  lastHttpStatus: integer("lastHttpStatus"),
  lastFailureReason: varchar("lastFailureReason", { length: 500 }),
  circuitState: enumText("circuitState", ["closed", "open", "half_open"]).default("closed").notNull(),
  circuitFailureCount: integer("circuitFailureCount").default(0).notNull(),
  circuitOpenedAt: timestamp("circuitOpenedAt"),
  circuitNextAttemptAt: timestamp("circuitNextAttemptAt"),
  circuitLastError: text("circuitLastError"),
  consecutive403Count: integer("consecutive403Count").default(0).notNull(),
  last403AlertedAt: timestamp("last403AlertedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export type IngestionSource = typeof ingestionSources.$inferSelect;
export type InsertIngestionSource = typeof ingestionSources.$inferInsert;

export const discoveredEventCandidates = pgTable("discoveredEventCandidates", {
  id: serial("id").primaryKey(),
  canonicalUrl: varchar("canonicalUrl", { length: 1000 }).notNull().unique(),
  platform: varchar("platform", { length: 120 }).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  eventDate: timestamp("eventDate").notNull(),
  city: varchar("city", { length: 100 }).notNull(),
  venueNameRaw: varchar("venueNameRaw", { length: 255 }),
  matchedGenres: text("matchedGenres").array().default(sql`'{}'::text[]`).notNull(),
  flyerUrl: varchar("flyerUrl", { length: 1000 }),
  description: text("description"),
  sourceType: varchar("sourceType", { length: 64 }).default("public").notNull(),
  status: enumText("status", ["pending", "approved", "rejected"]).default("pending").notNull(),
  discoveredAt: timestamp("discoveredAt").defaultNow().notNull(),
  reviewedAt: timestamp("reviewedAt"),
}, table => ({
  statusDateIdx: index("discovered_candidates_status_date_idx").on(table.status, table.eventDate),
  genreIdx: index("discovered_candidates_genre_idx").on(table.status, table.city),
}));

export type DiscoveredEventCandidate = typeof discoveredEventCandidates.$inferSelect;
export type InsertDiscoveredEventCandidate = typeof discoveredEventCandidates.$inferInsert;

export const ingestionLeases = pgTable("ingestionLeases", {
  lockKey: varchar("lockKey", { length: 160 }).primaryKey(),
  holderId: varchar("holderId", { length: 120 }).notNull(),
  leaseUntil: timestamp("leaseUntil").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export const ingestionSourceHandleAuditLogs = pgTable("ingestionSourceHandleAuditLogs", {
  id: serial("id").primaryKey(),
  sourceKey: varchar("sourceKey", { length: 120 }).notNull(),
  previousHandle: varchar("previousHandle", { length: 180 }),
  nextHandle: varchar("nextHandle", { length: 180 }),
  changedByOpenId: varchar("changedByOpenId", { length: 160 }),
  changedAt: timestamp("changedAt").defaultNow().notNull(),
}, table => ({
  sourceChangedIdx: index("ingestionSourceHandleAuditLogs_source_changed_idx").on(table.sourceKey, table.changedAt),
}));

export type IngestionSourceHandleAuditLog = typeof ingestionSourceHandleAuditLogs.$inferSelect;
export type InsertIngestionSourceHandleAuditLog = typeof ingestionSourceHandleAuditLogs.$inferInsert;

export const ingestionSourceActionAuditLogs = pgTable("ingestionSourceActionAuditLogs", {
  id: serial("id").primaryKey(),
  sourceKey: varchar("sourceKey", { length: 120 }).notNull(),
  action: enumText("action", ["reactivated", "reprocessed"]).notNull(),
  operatorOpenId: varchar("operatorOpenId", { length: 160 }),
  details: varchar("details", { length: 500 }),
  actedAt: timestamp("actedAt").defaultNow().notNull(),
}, table => ({
  sourceActedIdx: index("ingestionSourceActionAuditLogs_source_acted_idx").on(table.sourceKey, table.actedAt),
}));

export type IngestionSourceActionAuditLog = typeof ingestionSourceActionAuditLogs.$inferSelect;
export type InsertIngestionSourceActionAuditLog = typeof ingestionSourceActionAuditLogs.$inferInsert;

export const systemHealthTransitions = pgTable("systemHealthTransitions", {
  id: serial("id").primaryKey(),
  previousStatus: enumText("previousStatus", ["healthy", "degraded", "critical"]),
  nextStatus: enumText("nextStatus", ["healthy", "degraded", "critical"]).notNull(),
  reason: varchar("reason", { length: 500 }).notNull(),
  observedAt: timestamp("observedAt").defaultNow().notNull(),
}, table => ({
  observedIdx: index("systemHealthTransitions_observed_idx").on(table.observedAt),
}));

export type SystemHealthTransition = typeof systemHealthTransitions.$inferSelect;
export type InsertSystemHealthTransition = typeof systemHealthTransitions.$inferInsert;

export const catalogSnapshots = pgTable("catalogSnapshots", {
  id: serial("id").primaryKey(),
  snapshotHash: varchar("snapshotHash", { length: 64 }).notNull(),
  generatedAt: timestamp("generatedAt").notNull(),
  sourceCount: integer("sourceCount").notNull(),
  payloadJson: text("payloadJson").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  createdIdx: index("catalogSnapshots_created_idx").on(table.createdAt),
}));

export type CatalogSnapshot = typeof catalogSnapshots.$inferSelect;
export type InsertCatalogSnapshot = typeof catalogSnapshots.$inferInsert;

export const apifyDailyUsage = pgTable("apifyDailyUsage", {
  dateKey: varchar("dateKey", { length: 10 }).primaryKey(),
  requestCount: integer("requestCount").default(0).notNull(),
  dailyLimit: integer("dailyLimit").notNull(),
  lastBlockedAt: timestamp("lastBlockedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});
export type ApifyDailyUsage = typeof apifyDailyUsage.$inferSelect;
export type InsertApifyDailyUsage = typeof apifyDailyUsage.$inferInsert;

export const filteredStoryExportJobs = pgTable("filteredStoryExportJobs", {
  id: varchar("id", { length: 128 }).primaryKey(),
  format: enumText("format", ["csv", "json"]).notNull(),
  status: enumText("status", ["queued", "processing", "completed", "failed", "cancelled", "expired"]).default("queued").notNull(),
  progress: integer("progress").default(0).notNull(),
  filtersJson: text("filtersJson").notNull(),
  fileKey: varchar("fileKey", { length: 512 }),
  fileName: varchar("fileName", { length: 180 }),
  contentType: varchar("contentType", { length: 120 }),
  errorMessage: varchar("errorMessage", { length: 500 }),
  createdByOpenId: varchar("createdByOpenId", { length: 160 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
  expiresAt: timestamp("expiresAt").notNull(),
  completedAt: timestamp("completedAt"),
  cancelledAt: timestamp("cancelledAt"),
  leaseOwner: varchar("leaseOwner", { length: 128 }),
  leaseExpiresAt: timestamp("leaseExpiresAt"),
  recoveryAttempts: integer("recoveryAttempts").default(0).notNull(),
  lastRecoveredAt: timestamp("lastRecoveredAt"),
  fileDeletePending: integer("fileDeletePending").$type<boolean>().default(sql`0`).notNull(),
  fileDeletedAt: timestamp("fileDeletedAt"),
}, table => ({
  statusUpdatedIdx: index("filteredStoryExportJobs_status_updated_idx").on(table.status, table.updatedAt),
  expiryIdx: index("filteredStoryExportJobs_expiry_idx").on(table.expiresAt),
  ownerIdx: index("filteredStoryExportJobs_owner_created_idx").on(table.createdByOpenId, table.createdAt),
  leaseIdx: index("filteredStoryExportJobs_status_lease_idx").on(table.status, table.leaseExpiresAt),
}));
export type FilteredStoryExportJob = typeof filteredStoryExportJobs.$inferSelect;
export type InsertFilteredStoryExportJob = typeof filteredStoryExportJobs.$inferInsert;
export const rateLimitBuckets = pgTable("rateLimitBuckets", {
  bucketKey: varchar("bucketKey", { length: 255 }).primaryKey(),
  requestCount: integer("requestCount").default(0).notNull(),
  resetAt: timestamp("resetAt").notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
});

export type RateLimitBucket = typeof rateLimitBuckets.$inferSelect;
export type InsertRateLimitBucket = typeof rateLimitBuckets.$inferInsert;
export const apifyProcessedItems = pgTable("apifyProcessedItems", {
  itemFingerprint: varchar("itemFingerprint", { length: 64 }).primaryKey(),
  providerItemId: varchar("providerItemId", { length: 255 }),
  routine: varchar("routine", { length: 64 }).notNull(),
  mediaUrl: varchar("mediaUrl", { length: 1000 }),
  actorRunId: varchar("actorRunId", { length: 160 }),
  status: enumText("status", ["processing", "completed"]).default("processing").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  completedAt: timestamp("completedAt"),
}, table => ({
  providerRoutineIdx: index("apifyProcessedItems_provider_routine_idx").on(table.providerItemId, table.routine),
}));

export type ApifyProcessedItem = typeof apifyProcessedItems.$inferSelect;
export type InsertApifyProcessedItem = typeof apifyProcessedItems.$inferInsert;

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: serial("id").primaryKey(),
  userId: integer("userId"),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  endpointUnique: uniqueIndex("push_subscriptions_endpoint_unique").on(table.endpoint),
}));

export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type InsertPushSubscription = typeof pushSubscriptions.$inferInsert;

export const pushDispatches = pgTable("push_dispatches", {
  id: serial("id").primaryKey(),
  dispatchType: varchar("dispatchType", { length: 32 }).notNull(),
  title: varchar("title", { length: 120 }).notNull(),
  sent: integer("sent").default(0).notNull(),
  failed: integer("failed").default(0).notNull(),
  expired: integer("expired").default(0).notNull(),
  errorMessage: varchar("errorMessage", { length: 255 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  createdIdx: index("push_dispatches_created_idx").on(table.createdAt),
}));
export type PushDispatch = typeof pushDispatches.$inferSelect;
export type InsertPushDispatch = typeof pushDispatches.$inferInsert;

export const engagementEvents = pgTable("engagementEvents", {
  id: serial("id").primaryKey(),
  eventType: varchar("eventType", { length: 64 }).notNull(),
  eventId: integer("eventId"),
  venueSlug: varchar("venueSlug", { length: 180 }),
  channel: varchar("channel", { length: 32 }),
  source: varchar("source", { length: 32 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  createdAtIdx: index("engagement_events_created_at_idx").on(table.createdAt),
  eventIdx: index("engagement_events_event_idx").on(table.eventId, table.eventType),
  venueIdx: index("engagement_events_venue_idx").on(table.venueSlug, table.eventType),
}));
export type EngagementEvent = typeof engagementEvents.$inferSelect;

/** Session-scoped attribution and outbound conversion events. No personal identifiers are stored. */
export const siteVisits = pgTable("siteVisits", {
  id: serial("id").primaryKey(),
  eventType: varchar("eventType", { length: 32 }).notNull(),
  sessionId: varchar("sessionId", { length: 96 }).notNull(),
  source: varchar("source", { length: 80 }),
  medium: varchar("medium", { length: 80 }),
  campaign: varchar("campaign", { length: 160 }),
  referrer: varchar("referrer", { length: 1000 }),
  path: varchar("path", { length: 220 }),
  eventId: integer("eventId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, table => ({
  sessionPageviewIdx: index("siteVisits_session_pageview_idx").on(table.sessionId, table.eventType),
  sourceCreatedIdx: index("siteVisits_source_created_idx").on(table.source, table.createdAt),
  eventCreatedIdx: index("siteVisits_event_created_idx").on(table.eventId, table.createdAt),
}));
export type SiteVisit = typeof siteVisits.$inferSelect;
export type InsertSiteVisit = typeof siteVisits.$inferInsert;
