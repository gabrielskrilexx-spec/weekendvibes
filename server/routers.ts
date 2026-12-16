import { z } from "zod";
import { COOKIE_NAME } from "@shared/const";
import { TRPCError } from "@trpc/server";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import {
  adminProcedure,
  publicProcedure,
  protectedProcedure,
  router,
} from "./_core/trpc";
import {
  deleteEvent,
  deleteEvents,
  getEventById,
  listRelatedEvents,
  getEventBySlug,
  listEvents,
  listTodayEvents,
  resolveOperationalAlert,
  resolveAllOperationalAlerts,
  resolveOperationalAlertsBefore,
  resetActiveIngestionSourceCircuitBreakers,
  reactivateIngestionSourceCircuitBreaker,
  saveEvent,
  updateEvent,
  updateEventsPublication,
  listDraftEvents,
  listFavoriteEventIds,
  toggleFavoriteEvent,
  setEventReminder,
  listUserReminders,
  listIngestionSources,
  listFilteredIngestionSources,
  listLatestInstagramSyncStatuses,
  getIngestionSourceSummary,
  getConsolidatedIngestionSourceReport,
  listCatalogSnapshots,
  getExecutiveObservabilityReport,
  listIngestionSourceHandleAudit,
  listIngestionSourceActionAudit,
  listIngestionSourceOperationalTimeline,
  recordIngestionSourceAction,
  markIngestionSourceResult,
  createIngestionSource,
  updateIngestionSource,
  getPublicFeedRolloverHour,
  setPublicFeedRolloverHour,
  listOperationalAlerts,
  listActiveLocationAliasValues,
  getDatabaseErrorDiagnostic,
  getDatabaseErrorLogContext,
  getOperationalSchemaDiagnostics,
  getApifyDailyUsageStatus,
  setApifyDailyRequestLimit,
  getVenuePageData,
  recordEngagementEvent,
  listEngagementRanking,
  getInstagramAttributionSummary,
  getPushDiagnostics,
  recordPushDispatch,
  listExactDuplicateDiagnostics,
} from "./db";
import { PushServiceConfigurationError, sendPushNotification } from "./push-notifications";
import { getLLMConfigurationStatus, invokeLLM } from "./_core/llm";
import { isSandboxRestrictedError } from "./external-fetch";
import { validateMetaBusinessDiscoveryProfile } from "./instagram-pipeline";
import {
  getWednesdayRoutineStatus,
  getIngestionChunkSources,
  runIngestionSourceChunk,
  getInstagramManualConfigIssue,
  queueWednesdayRoutineNow,
} from "./manual-ingestion";
import {
  listIngestionReport,
  listIngestionLogs,
  reprocessIngestionSource,
  sanitizeReprocessErrorForTest,
  updateIngestionRunOcrText,
  reprocessIngestionRunOcr,
  approveFilteredInstagramStory,
  listFilteredStoriesPage,
  listAllFilteredStories,
  buildFilteredStoriesCsv,
  getFilteredStoryDetail,
  listFilteredStoryAuditPage,
  getBrandMonitoringMetrics,
  startIngestionRun,
  finishIngestionRun,
} from "./ingestion-reports";
import {
  createLocationAlias,
  deleteLocationAlias,
  listActiveVenueCatalog,
  listLocationAliases,
  updateLocationAlias,
  listPotentialEventCollisions,
  listCircuitBreakerStatuses,
} from "./db";
import { listGeocodingSummary, processPendingGeocoding } from "./geocoding";
import { approveManualReviewEvent, approveManualReviewEvents, expireStaleManualReviewHighlights, getManualReviewMetrics, listManualReviewAuditHistory, listManualReviewEvents, rejectManualReviewEvent, rejectManualReviewEvents, undoManualReviewAction, undoManualReviewActions, updateManualReviewEvent, type ManualReviewEventInput } from "./manual-review";
import { runDryRun } from "./dry-run";
import { normalizeJsonForTransport } from "./transport";
import { consolidatedCatalogFilename, consolidatedCatalogToCsv } from "./consolidated-export";
import { getSandboxMockSettings, setSandboxMocksAllowed, shouldUseSandboxMocks } from "./ingestion-preview-settings";
import { isAdminUser } from "./_core/admin-auth";
import { runObservabilitySnapshotMaintenance } from "./scheduled-observability-maintenance";
import { createPersistentExportJob, getPersistentExportJobStatus, getPersistentExportDownload, cancelPersistentExportJob, purgePersistentExportJobs, recoverOrphanedExportJobs, listExportHistory, listPendingFileDeleteQueue, getExportJobsMetrics, evaluateExportJobsOperationalAlerts, getExportJobsMetricsTrend, getExportJobAlertDetail, getExportJobsAlertSettings, updateExportJobsAlertSettings, getExportJobsTrendBucket, getExportJobsAlertEfficiency, compareExportJobsEfficiency, listExportJobsAlertSettingsHistory, recordExportAlertEvaluationSnapshot, listExportAlertEvaluationSnapshots, getExportJobsEfficiencyBucket, getExportJobsAlertEfficiencyTrend } from "./filtered-story-export-jobs";
import { compareHeartbeatExecutionStats, evaluateHeartbeatHealth, evaluateHeartbeatPerformance, getHeartbeatExecutionStats, getHeartbeatHealthSettings, getHeartbeatExecutionSummary, listHeartbeatExecutionEvents, listHeartbeatHealthSettingsHistory, listHeartbeatIncidentsByRegression, recordHeartbeatExecutionEvent, updateHeartbeatHealthSettings, type HeartbeatEventType, type HeartbeatHealthEnvironment } from "./heartbeat-observability";
import { approveGenreDiscoveryCandidate, DISCOVERY_CITIES, DISCOVERY_GENRES, listGenreDiscoveryCandidates, rejectGenreDiscoveryCandidate, runGenreDiscoveryScan } from "./genre-discovery";
import { guardedFetchPublicPage, isAllowedManualImportVenue, publicPageToOneOffEvent } from "./ingestion";
import { DISCOVERY_SOURCE_KEYS } from "../shared/discovery-sources";

const safeFilter = (max = 120) => z.string().trim().max(max).optional();

function isInstagramConfigurationError(message: string) {
  return /missing required environment variable|token|cookie|sess[aã]o|credencial|credential|HTTP\s*(400|401|403|404)|actor.*not found|actor.*não encontrado/i.test(message);
}
const latitudeInput = z
  .string()
  .regex(/^-?(?:90(?:\.0+)?|[1-8]?\d(?:\.\d+)?)$/)
  .optional();
const longitudeInput = z
  .string()
  .regex(/^-?(?:180(?:\.0+)?|1[0-7]\d(?:\.\d+)?|\d{1,2}(?:\.\d+)?)$/)
  .optional();

const manualReviewStatusInput = z.enum(["pending", "approved", "rejected", "expired"]);
const manualReviewFiltersInput = z.object({
  status: manualReviewStatusInput.optional(),
  sourceType: z.string().trim().max(64).optional(),
  from: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
  to: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(100).default(25),
}).strict();
const manualReviewEventInput = z.object({
  id: z.number().int().positive().optional(),
  title: z.string().trim().min(3).max(255),
  eventDate: z.coerce.date().nullable().optional(),
  endDate: z.coerce.date().nullable().optional(),
  locationName: z.string().trim().max(255).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  city: z.enum(["Santos", "Guarujá"]).nullable().optional(),
  category: z.enum(["show", "balada", "evento_musical"]).nullable().optional(),
  genre: z.string().trim().max(80).nullable().optional(),
  summary: z.string().max(5000).nullable().optional(),
  priceCents: z.number().int().nonnegative().nullable().optional(),
  sourceUrl: z.string().trim().max(1000).nullable().optional(),
  sourceType: z.string().trim().max(64).nullable().optional(),
  imageUrl: z.string().trim().max(1000).nullable().optional(),
  rawText: z.string().max(16000).nullable().optional(),
  reason: z.string().trim().min(1).max(160),
}).strict();
const manualReviewEventOutput = z.object({
  id: z.number().int().positive(),
  sourceUrl: z.string().nullable(),
  sourceType: z.string().nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  eventDate: z.string().datetime().nullable(),
  endDate: z.string().datetime().nullable(),
  locationName: z.string().nullable(),
  address: z.string().nullable(),
  city: z.string().nullable(),
  category: z.enum(["show", "balada", "evento_musical"]).nullable(),
  genre: z.string().nullable(),
  priceCents: z.number().int().nullable(),
  imageUrl: z.string().nullable(),
  rawText: z.string().nullable(),
  reason: z.string(),
  status: manualReviewStatusInput,
  reviewedBy: z.string().nullable(),
  reviewedAt: z.string().datetime().nullable(),
  publishedEventId: z.number().int().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();
const manualReviewPageOutput = z.object({
  items: z.array(manualReviewEventOutput).max(100),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(100),
  nextOffset: z.number().int().nonnegative().nullable(),
  hasNextPage: z.boolean(),
}).strict();
const manualReviewMetricsOutput = z.object({
  published: z.number().int().nonnegative(),
  awaitingReview: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
}).strict();
const manualReviewAuditHistoryOutput = z.array(z.object({
  id: z.number().int().positive(),
  action: z.enum(["edited", "approved", "rejected", "expired", "undone"]),
  changedByOpenId: z.string().min(1).max(160),
  createdAt: z.string().datetime(),
  changes: z.array(z.object({
    field: z.string().min(1).max(64),
    before: z.string().nullable(),
    after: z.string().nullable(),
  }).strict()).max(20),
}).strict()).max(100);
const manualReviewBulkInput = z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) }).strict();
const manualReviewBulkOutput = z.object({ success: z.literal(true), count: z.number().int().nonnegative(), ids: z.array(z.number().int().positive()).max(100) }).strict();

function throwSanitizedAdminMutationError(
  error: unknown,
  fallback: string
): never {
  const raw = error instanceof Error ? error.message : "";
  const message = /Database unavailable|timeout|network|fetch/i.test(raw)
    ? "O serviço está temporariamente indisponível. Tente novamente."
    : /foreign|constraint|referenc|depend/i.test(raw)
      ? "Não foi possível concluir a ação porque existem dependências relacionadas."
      : fallback;
  throw new TRPCError({
    code: /Database unavailable/i.test(raw)
      ? "SERVICE_UNAVAILABLE"
      : "INTERNAL_SERVER_ERROR",
    message,
  });
}

const eventInput = z.object({
  title: z.string().trim().min(3).max(160),
  slug: z
    .string()
    .trim()
    .min(3)
    .max(180)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().max(5000).optional(),
  eventDate: z.coerce.date(),
  endDate: z.coerce.date().optional(),
  locationName: z.string().trim().min(2).max(180),
  address: z.string().trim().max(300).optional(),
  neighborhood: z.string().trim().max(120).optional(),
  formattedAddress: z.string().trim().max(360).optional(),
  city: z.enum(["Santos", "Guarujá"]),
  category: z.enum(["show", "balada", "evento_musical"]),
  genre: z
    .enum(["funk", "house_eletronica", "rap_trap"])
    .optional(),
  priceCents: z.number().int().min(0).default(0),
  sourceUrl: z
    .string()
    .url()
    .refine(
      value => value === "" || /^https:\/\//i.test(value),
      "A fonte deve usar HTTPS"
    )
    .optional()
    .or(z.literal("")),
  imageUrl: z
    .string()
    .url()
    .refine(
      value => value === "" || /^https:\/\//i.test(value),
      "A imagem deve usar HTTPS"
    )
    .optional()
    .or(z.literal("")),
  latitude: latitudeInput,
  longitude: longitudeInput,
  sourceHash: z
    .string()
    .trim()
    .max(255)
    .regex(/^[A-Za-z0-9:_-]+$/)
    .optional(),
  isPublished: z.number().int().min(0).max(1).default(1),
});

const adminOnly = adminProcedure;
const adminRoutineSourceOutput = z
  .object({
    imported: z.number().int().nonnegative().optional(),
    persisted: z.number().int().nonnegative().optional(),
    added: z.number().int().nonnegative().optional(),
    updated: z.number().int().nonnegative().optional(),
    ignored: z.number().int().nonnegative().optional(),
  })
  .passthrough();
const adminRoutineErrorOutput = z.union([
  z.string().max(240),
  z.object({
    sourceKey: z.string().min(1).max(160),
    status: z.number().int().nullable(),
    message: z.string().max(240),
  }).passthrough(),
]);
const ingestionLogsOutput = z
  .object({
    updatedAt: z.string(),
    isLive: z.boolean(),
    logs: z.array(
      z
        .object({
          id: z.string(),
          runId: z.string(),
          kind: z.enum(["heartbeat", "ingestion", "retry", "alert"]),
          timestamp: z.string(),
          label: z.string(),
          status: z.string(),
          sourceKey: z.string().nullable(),
          message: z.string().nullable(),
          sandboxRestricted: z.boolean().optional(),
        })
        .strict()
    ),
  })
  .strict();
const adminRoutineSuccessOutput = z
  .object({
    ok: z.literal(true),
    archived: z.number().int().nonnegative(),
    publicSources: adminRoutineSourceOutput,
    instagram: adminRoutineSourceOutput,
    startedAt: z.string(),
    finishedAt: z.string(),
    status: z.enum(["succeeded", "partial"]).optional(),
    errors: z.array(adminRoutineErrorOutput).max(50).optional(),
    automationSummary: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const adminRoutineFailureOutput = z
  .object({
    ok: z.literal(false),
    message: z.string().min(1).max(240),
    details: z.array(z.string().max(240)).max(20),
  })
  .strict();
const adminRoutineAcceptedOutput = z.object({
  ok: z.literal(true),
  accepted: z.literal(true),
  runId: z.number().int().positive(),
  startedAt: z.string(),
  status: z.literal("running"),
}).strict();
const adminRoutineOutput = z.union([
  adminRoutineSuccessOutput,
  adminRoutineAcceptedOutput,
  adminRoutineFailureOutput,
]);
const ingestionChunkSuccessOutput = z.object({
  ok: z.literal(true),
  sourceKey: z.string().min(1).max(160),
  dryRun: z.boolean(),
  status: z.enum(["succeeded", "partial", "queued", "SANDBOX_RESTRICTED"]),
  read: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  ignored: z.number().int().nonnegative(),
  errors: z.array(z.string().max(240)).max(20),
  durationMs: z.number().int().nonnegative(),
  sandboxRestricted: z.boolean().optional(),
  previewMock: z.boolean().optional(),
  dryRunSampling: z.object({ sourceKey: z.string().min(1).max(160), limit: z.number().int().positive(), discovered: z.number().int().nonnegative(), inspected: z.number().int().nonnegative() }).strict().optional(),
  accepted: z.literal(true).optional(),
  runId: z.number().int().positive().optional(),
}).strict();
const ingestionChunkFailureOutput = z.object({
  ok: z.literal(false),
  sourceKey: z.string().min(1).max(160),
  dryRun: z.boolean(),
  status: z.literal("failed"),
  message: z.string().min(1).max(240),
  errors: z.array(z.string().max(240)).max(20),
  durationMs: z.number().int().nonnegative(),
  sandboxRestricted: z.boolean().optional(),
  previewMock: z.boolean().optional(),
}).strict();
const ingestionChunkOutput = z.union([ingestionChunkSuccessOutput, ingestionChunkFailureOutput]);
const mutationAckOutput = z
  .object({ ok: z.literal(true), id: z.number().int().positive().optional() })
  .strict();
const adminBatchMutationOutput = z
  .object({
    success: z.literal(true),
    count: z.number().int().nonnegative(),
    ids: z.array(z.string().min(1).max(32)),
  })
  .strict();
const aliasRemoveOutput = z
  .object({ success: z.literal(true), deletedId: z.string().min(1).max(32) })
  .strict();
const ocrEditOutput = z
  .object({ success: z.literal(true), runId: z.number().int().positive(), entryIndex: z.number().int().nonnegative().max(24), ocrText: z.string().max(5000) })
  .strict();
const eventCreateOutput = z
  .object({
    created: z.boolean(),
    id: z.number().int().positive().nullable(),
    duplicate: z.boolean(),
    updated: z.boolean(),
  })
  .strict();
const eventUpdateOutput = z
  .object({
    ok: z.literal(true),
    updated: z.boolean(),
    id: z.number().int().positive(),
  })
  .strict();
const draftEventOutput = z
  .object({
    id: z.number().int().positive(),
    title: z.string(),
    eventDate: z.string().datetime(),
    locationName: z.string(),
    address: z.string().nullable(),
    city: z.enum(["Santos", "Guarujá"]),
    category: z.enum(["show", "balada", "evento_musical"]),
    genre: z.string().nullable(),
    sourceUrl: z.string().nullable(),
    sourceType: z.string().nullable(),
    imageUrl: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();
const draftEventsOutput = z
  .object({
    items: z.array(draftEventOutput).max(100),
    total: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(100),
  })
  .strict();
const favoriteOutput = z.object({ isFavorite: z.boolean() }).strict();
const reminderOutput = z
  .object({
    active: z.boolean(),
    hoursBefore: z.number().int().positive(),
    remindAt: z.string().nullable(),
  })
  .strict();
const eventRemoveOutput = z.object({ success: z.literal(true), deletedId: z.string().min(1).max(32) }).strict();
const storiesSyncOutput = z.object({ success: z.literal(true) }).strict();
const filteredStoriesFilterInput = z.object({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(100).default(25),
  reason: z.string().trim().max(120).optional(),
  username: z.string().trim().max(160).optional(),
  status: z.enum(["pending", "approved"]).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sort: z.array(z.object({ column: z.enum(["date", "source", "status"]), direction: z.enum(["asc", "desc"]) }).strict()).min(1).max(3).default([{ column: "date", direction: "desc" }]),
}).strict();
const filteredStoryOutput = z.object({
  id: z.string().min(1).max(500),
  runId: z.number().int().positive(),
  username: z.string().max(160),
  mediaOrigin: z.enum(["story", "highlight"]),
  imageUrl: z.string().url().or(z.literal("")),
  sourceUrl: z.string().url().or(z.literal("")),
  postedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  ocrText: z.string().max(5000),
  rawText: z.string().max(5000),
  reasons: z.array(z.string().max(240)).max(20),
  status: z.enum(["pending", "approved"]),
  approvedBy: z.string().max(160).nullable(),
  approvedAt: z.string().nullable(),
}).strict();
const filteredStoriesPageOutput = z.object({
  items: z.array(filteredStoryOutput),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(50),
  nextOffset: z.number().int().nonnegative().nullable(),
  hasNextPage: z.boolean(),
}).strict();
const filteredStoryAuditOutput = z.object({
  action: z.enum(["ocr_edit", "approval"]),
  previousText: z.string().nullable(),
  nextText: z.string().nullable(),
  status: z.string().nullable(),
  actorOpenId: z.string().min(1).max(160),
  createdAt: z.string(),
}).strict();
const filteredStoryAuditPageOutput = z.object({
  items: z.array(filteredStoryAuditOutput).max(50),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(50),
  nextOffset: z.number().int().nonnegative().nullable(),
  hasNextPage: z.boolean(),
}).strict();
const exportHistoryItemOutput = z.object({ jobId: z.string(), status: z.enum(["queued", "processing", "completed", "failed", "cancelled", "expired"]), progress: z.number().int().min(0).max(100), fileName: z.string().nullable(), contentType: z.string().nullable(), error: z.string().nullable(), fileDeletePending: z.boolean(), createdAt: z.string(), updatedAt: z.string(), format: z.enum(["csv", "json"]) }).strict();
const exportHistoryPageOutput = z.object({ items: z.array(exportHistoryItemOutput).max(50), total: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), limit: z.number().int().positive().max(50), nextOffset: z.number().int().nonnegative().nullable(), hasNextPage: z.boolean() }).strict();
const heartbeatEventTypeInput = z.enum(["started", "step", "log", "alert", "completed", "failed", "timeout"]);
const heartbeatEnvironmentInput = z.enum(["development", "preview", "production"]);
const heartbeatExecutionIdInput = z.object({ heartbeatExecutionId: z.string().trim().min(1).max(160) }).strict();
const heartbeatTimelineInput = heartbeatExecutionIdInput.extend({ eventType: heartbeatEventTypeInput.optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(100).default(50) }).strict();
const heartbeatTimelineEventOutput = z.object({ id: z.string(), heartbeatExecutionId: z.string(), eventType: heartbeatEventTypeInput, sequence: z.number().int().nonnegative(), timestamp: z.string().datetime(), durationMs: z.number().int().nonnegative().nullable(), status: z.string().nullable(), message: z.string().nullable(), metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) }).strict();
const heartbeatTimelinePageOutput = z.object({ items: z.array(heartbeatTimelineEventOutput).max(100), total: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), limit: z.number().int().positive().max(100), nextOffset: z.number().int().nonnegative().nullable(), hasNextPage: z.boolean() }).strict();
const heartbeatSummaryOutput = z.object({ heartbeatExecutionId: z.string(), startedAt: z.string().datetime().nullable(), finishedAt: z.string().datetime().nullable(), durationMs: z.number().int().nonnegative().nullable(), status: z.enum(["running", "succeeded", "failed", "timeout", "unknown"]), eventCount: z.number().int().nonnegative(), alertCount: z.number().int().nonnegative() }).strict();
const heartbeatHealthSettingsOutput = z.object({ environment: heartbeatEnvironmentInput, maxDurationMs: z.number().int().min(100).max(600000), failureThreshold: z.number().int().min(1).max(10), cooldownHours: z.number().int().min(1).max(168), minSuccessRate: z.number().min(0).max(1), maxP95DurationMs: z.number().int().min(100).max(600000), minRegressionSuccessRateDrop: z.number().min(0).max(1), maxRegressionP95IncreasePercent: z.number().min(0).max(500), warningRegressionPct: z.number().min(0).max(500), criticalRegressionPct: z.number().min(0).max(1000) }).strict();
const heartbeatHealthUpdateOutput = heartbeatHealthSettingsOutput.extend({ changedByOpenId: z.string().min(1).max(160), changedAt: z.string().datetime() }).strict();
const heartbeatHealthHistoryOutput = z.object({ items: z.array(z.object({ id: z.string(), environment: heartbeatEnvironmentInput, previousValue: z.string(), nextValue: z.string(), changedByOpenId: z.string(), changedAt: z.string().datetime() }).strict()).max(50), offset: z.number().int().nonnegative(), limit: z.number().int().positive().max(50), nextOffset: z.number().int().nonnegative().nullable(), hasNextPage: z.boolean() }).strict();
const heartbeatStatsPointOutput = z.object({ bucketStart: z.string().datetime(), totalExecutions: z.number().int().nonnegative(), successfulExecutions: z.number().int().nonnegative(), successRate: z.number().min(0).max(1), p95DurationMs: z.number().int().nonnegative(), incidentCount: z.number().int().nonnegative() }).strict();
const heartbeatStatsOutput = z.object({ from: z.string().datetime(), to: z.string().datetime(), totalExecutions: z.number().int().nonnegative(), successfulExecutions: z.number().int().nonnegative(), successRate: z.number().min(0).max(1), p95DurationMs: z.number().int().nonnegative(), incidentCount: z.number().int().nonnegative(), points: z.array(heartbeatStatsPointOutput).max(366) }).strict();
const heartbeatPeriodInput = z.object({ from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict();
const heartbeatCompareOutput = z.object({ first: heartbeatStatsOutput, second: heartbeatStatsOutput, deltas: z.object({ successRate: z.object({ absolute: z.number(), percent: z.number() }).strict(), p95DurationMs: z.object({ absolute: z.number(), percent: z.number() }).strict(), incidentCount: z.object({ absolute: z.number(), percent: z.number() }).strict() }).strict() }).strict();
const heartbeatPerformanceOutput = z.object({ heartbeatExecutionId: z.string(), settings: heartbeatHealthSettingsOutput, alerts: z.array(z.enum(["heartbeat_success_rate_degraded", "heartbeat_p95_degraded", "heartbeat_period_regression"])).max(3), evaluatedAt: z.string().datetime() }).strict();
const heartbeatIncidentPageOutput = z.object({ items: z.array(z.object({ id: z.string(), heartbeatExecutionId: z.string(), eventType: heartbeatEventTypeInput, sequence: z.number().int().nonnegative(), timestamp: z.string().datetime(), durationMs: z.number().int().nonnegative().nullable(), status: z.string().nullable(), message: z.string().nullable(), metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) }).strict()).max(100), offset: z.number().int().nonnegative(), limit: z.number().int().positive().max(100), nextOffset: z.number().int().nonnegative().nullable(), hasNextPage: z.boolean() }).strict();
const dryRunSuccessOutput = z
  .object({
    dryRun: z.literal(true),
    startedAt: z.string(),
    finishedAt: z.string(),
    durationMs: z.number().nonnegative(),
    sources: z.array(
      z
        .object({
          routine: z.enum(["public-agenda", "instagram-agenda"]),
          sourceKey: z.string(),
          durationMs: z.number().nonnegative().default(0),
          medianDurationMs: z.number().nonnegative().default(0),
          p95DurationMs: z.number().nonnegative().default(0),
          read: z.number().nonnegative(),
          filtered: z.number().nonnegative(),
          persistable: z.number().nonnegative(),
          duplicates: z.number().nonnegative(),
          errors: z.array(
            z
              .object({
                sourceUrl: z.string().optional(),
                status: z.number().nullable(),
                message: z.string(),
              })
              .strict()
          ),
          rejectionReasons: z.record(z.string(), z.number().nonnegative()),
          sandboxRestricted: z.boolean().optional(),
          previewMock: z.boolean().optional(),
        })
        .strict()
    ),
    totals: z
      .object({
        read: z.number().nonnegative(),
        filtered: z.number().nonnegative(),
        persistable: z.number().nonnegative(),
        duplicates: z.number().nonnegative(),
        errors: z.number().nonnegative(),
      })
      .strict(),
  })
  .strict();
const dryRunFailureOutput = z
  .object({
    dryRun: z.literal(false),
    success: z.literal(false),
    message: z.string().min(1).max(240),
    details: z.array(z.string().max(240)).max(20),
  })
  .strict();
const dryRunOutput = z.union([dryRunSuccessOutput, dryRunFailureOutput]);
 const sourceTelemetryOutput = z.array(z.object({ sourceKey: z.string(), runs: z.number().int().nonnegative(), successes: z.number().int().nonnegative(), successRate: z.number().min(0).max(1), averageLatencyMs: z.number().int().nonnegative(), p95LatencyMs: z.number().int().nonnegative(), simulatedExecutions: z.number().int().nonnegative(), errors: z.array(z.object({ category: z.enum(["waf", "anti_bot", "proxy", "timeout_dns", "sandbox", "other"]), count: z.number().int().nonnegative() }).strict()) }).strict());
const reprocessResultOutput = z
  .object({
    ok: z.boolean(),
    sourceKey: z.enum(["public", "instagram"]),
    routine: z.enum(["instagram-agenda", "manual-reprocess"]),
    imported: z.number().int().nonnegative(),
    counts: z
      .object({
        read: z.number().int().nonnegative(),
        filtered: z.number().int().nonnegative(),
        persisted: z.number().int().nonnegative(),
        duplicates: z.number().int().nonnegative(),
      })
      .strict(),
    degraded: z.boolean(),
    accepted: z.boolean(),
    runId: z.number().int().positive().optional(),
    error: z.string().nullable(),
  })
  .strict();
const reprocessSandboxOutput = z
  .object({
    success: z.literal(true),
    status: z.literal("SANDBOX_RESTRICTED"),
    read: z.literal(0),
    persisted: z.literal(0),
  })
  .strict();
const reprocessOutput = z.union([reprocessResultOutput, reprocessSandboxOutput]);

const discoveryFunnelOutput = z.object({
  fetched: z.number().int().nonnegative(),
  parsed: z.number().int().nonnegative(),
  rejectedByCity: z.number().int().nonnegative(),
  rejectedByGenre: z.number().int().nonnegative(),
  rejectedByDate: z.number().int().nonnegative(),
  duplicate: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
  persisted: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  empty: z.number().int().nonnegative(),
}).strict();
const discoveryPlatformStatOutput = z.object({
  platform: z.string(),
  funnel: discoveryFunnelOutput,
  state: z.enum(["ok", "blocked", "catalog_empty", "no_eligible_events", "all_events_filtered"]).optional(),
  blockedReasons: z.array(z.object({ httpStatus: z.number().int().nullable(), retryable: z.boolean(), message: z.string() }).strict()).optional(),
  apiDiagnostics: z.object({
    listingCount: z.number().int().nonnegative(),
    regionalFiltered: z.number().int().nonnegative(),
    regionalAliases: z.number().int().nonnegative(),
    detailsAttempted: z.number().int().nonnegative(),
    detailsFailed: z.number().int().nonnegative(),
    privateOrUnapprovedOrMissingClassification: z.number().int().nonnegative(),
    searchTermsAttempted: z.number().int().nonnegative(),
    searchFailed: z.number().int().nonnegative(),
    outsideRegion: z.number().int().nonnegative(),
    missingGenre: z.number().int().nonnegative(),
    futureEligible: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }).strict().optional(),
  totalUrls: z.number().int().nonnegative(),
  totalEvents: z.number().int().nonnegative(),
  discardedByCity: z.number().int().nonnegative(),
  discardedByGenre: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  duplicateItems: z.array(z.object({ title: z.string(), url: z.string() }).strict()).max(50),
  failures: z.number().int().nonnegative(),
  emptyPages: z.number().int().nonnegative(),
  apifyStatus: z.enum(["not_configured", "succeeded", "empty", "timeout", "failed"]).optional(),
  apifyMessage: z.string().optional(),
  apifyUrls: z.array(z.string().url()).optional(),
  apiStatus: z.enum(["succeeded", "empty", "failed"]).optional(),
  apiMessage: z.string().optional(),
}).strict();
export const discoveryScanOutput = z.object({
  status: z.enum(["succeeded", "partial", "failed"]),
  timedOut: z.boolean(),
  errorCode: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  sourceKey: z.string().nullable(),
  runId: z.number().int().positive().nullable(),
  requests: z.number().int().nonnegative(),
  candidatesFound: z.number().int().nonnegative(),
  scannedPages: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
  inserted: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  filtered: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  funnel: discoveryFunnelOutput,
  platformStats: z.array(discoveryPlatformStatOutput),
}).strict();

const discoveryScanInput = z.object({
  sourceUrls: z.array(z.string().url()).max(50).optional(),
  sourceKey: z.enum(DISCOVERY_SOURCE_KEYS).optional(),
  connector: z.enum(DISCOVERY_SOURCE_KEYS).optional(),
  runId: z.number().int().positive().optional(),
}).strict().default({});

const compactDiscoveryDetails = (input: {
  sourceKey: string | null;
  status: "succeeded" | "partial" | "failed";
  durationMs: number;
  requests: number;
  candidatesFound: number;
  errorCode: string | null;
  platformStats: Array<{ platform: string; funnel: { fetched: number; eligible: number; persisted: number; duplicate: number; blocked: number; empty: number }; failures: number }>;
}) => ({
  discovery: {
    sourceKey: input.sourceKey,
    status: input.status,
    durationMs: input.durationMs,
    requests: input.requests,
    candidatesFound: input.candidatesFound,
    errorCode: input.errorCode,
    platforms: input.platformStats.slice(0, DISCOVERY_SOURCE_KEYS.length).map(stat => ({
      sourceKey: stat.platform,
      status: stat.failures > 0 ? "failed" : "succeeded",
      requests: stat.funnel.fetched,
      candidatesFound: stat.funnel.eligible,
      persisted: stat.funnel.persisted,
      duplicates: stat.funnel.duplicate,
      blocked: stat.funnel.blocked,
      empty: stat.funnel.empty,
    })),
  },
});

async function executeDiscoveryScan(input: z.infer<typeof discoveryScanInput>) {
  const sourceKey = input.sourceKey ?? input.connector ?? null;
  if (input.sourceKey && input.connector && input.sourceKey !== input.connector) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "sourceKey e connector devem apontar para o mesmo conector." });
  }
  const startedAt = Date.now();
  let runId = input.runId;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      const error = new Error("Tempo limite da varredura atingido") as Error & { code?: string };
      error.code = "DISCOVERY_DEADLINE";
      reject(error);
    }, 45_000);
  });
  const emptyResult = {
    scannedPages: 0, eligible: 0, inserted: 0, duplicates: 0, filtered: 0, errors: 0,
    funnel: { fetched: 0, parsed: 0, rejectedByCity: 0, rejectedByGenre: 0, rejectedByDate: 0, duplicate: 0, eligible: 0, persisted: 0, blocked: 0, empty: 0 },
    platformStats: [],
  };
  try {
    if (!runId) runId = await Promise.race([startIngestionRun({ routine: "discovery-scan", sourceKey: sourceKey ?? undefined }), timeout]);
    const result = await Promise.race([runGenreDiscoveryScan({ sourceKey: sourceKey ?? undefined, sourceUrls: input.sourceUrls, signal: controller.signal }), timeout]);
    const durationMs = Date.now() - startedAt;
    const response = { ...result, status: "succeeded" as const, timedOut: false, errorCode: null, durationMs, sourceKey, runId: runId ?? null, requests: result.scannedPages, candidatesFound: result.eligible };
    await finishIngestionRun(runId, { status: "succeeded", routine: "discovery-scan", sourceKey: sourceKey ?? undefined, durationMs, importedCount: result.inserted, failedCount: result.errors, counts: { read: result.scannedPages, filtered: result.filtered, persisted: result.inserted, duplicates: result.duplicates }, details: compactDiscoveryDetails(response) });
    return response;
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const errorCode = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "DISCOVERY_FAILED") : timedOut ? "DISCOVERY_DEADLINE" : "DISCOVERY_FAILED";
    const didTimeout = timedOut || errorCode === "DISCOVERY_DEADLINE";
    const status = didTimeout ? "partial" as const : "failed" as const;
    const response = { ...emptyResult, status, timedOut: didTimeout, errorCode, durationMs, sourceKey, runId: runId ?? null, requests: 0, candidatesFound: 0 };
    await finishIngestionRun(runId, { status, routine: "discovery-scan", sourceKey: sourceKey ?? undefined, durationMs, failedCount: 1, httpStatus: didTimeout ? 408 : 500, details: compactDiscoveryDetails(response) });
    return response;
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

export const appRouter = router({
  discovery: router({
    scanNow: adminOnly
      .input(discoveryScanInput)
      .output(discoveryScanOutput)
      .mutation(({ input }) => executeDiscoveryScan(input)),
    list: adminOnly
      .input(z.object({ status: z.enum(["pending", "approved", "rejected"]).default("pending"), genre: z.enum(DISCOVERY_GENRES).optional(), city: z.enum(DISCOVERY_CITIES).optional(), limit: z.number().int().positive().max(200).default(50), offset: z.number().int().nonnegative().default(0) }).strict())
      .output(z.object({ items: z.array(z.object({ id: z.number().int().positive(), canonicalUrl: z.string().url(), platform: z.string(), title: z.string(), eventDate: z.string().datetime(), city: z.string(), venueNameRaw: z.string().nullable(), matchedGenres: z.array(z.enum(DISCOVERY_GENRES)), flyerUrl: z.string().nullable(), description: z.string().nullable(), status: z.enum(["pending", "approved", "rejected"]), discoveredAt: z.string().datetime(), reviewedAt: z.string().datetime().nullable() }).strict()).max(200) }).strict())
      .query(async ({ input }) => ({ items: (await listGenreDiscoveryCandidates(input)).map(candidate => ({ id: candidate.id, canonicalUrl: candidate.canonicalUrl, platform: candidate.platform, title: candidate.title, eventDate: new Date(candidate.eventDate).toISOString(), city: candidate.city, venueNameRaw: candidate.venueNameRaw, matchedGenres: candidate.matchedGenres as Array<typeof DISCOVERY_GENRES[number]>, flyerUrl: candidate.flyerUrl, description: candidate.description, status: candidate.status, discoveredAt: new Date(candidate.discoveredAt).toISOString(), reviewedAt: candidate.reviewedAt ? new Date(candidate.reviewedAt).toISOString() : null })) })),
    approve: adminOnly
      .input(z.object({ id: z.number().int().positive(), addAsSource: z.boolean().default(false) }).strict())
      .output(z.object({ success: z.literal(true), eventId: z.number().int().positive().optional(), created: z.boolean(), addAsSource: z.boolean() }).strict())
      .mutation(async ({ input }) => { const result = await approveGenreDiscoveryCandidate(input.id, input.addAsSource); if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Candidato de descoberta não encontrado." }); return { success: true as const, eventId: result.eventId, created: result.created, addAsSource: result.addAsSource }; }),
    reject: adminOnly
      .input(z.object({ id: z.number().int().positive() }).strict())
      .output(z.object({ success: z.literal(true), id: z.number().int().positive() }).strict())
      .mutation(async ({ input }) => { const result = await rejectGenreDiscoveryCandidate(input.id); if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Candidato de descoberta não encontrado." }); return { success: true as const, id: result.id }; }),
  }),
  push: router({
    diagnostics: adminOnly
      .output(z.object({ vapidConfigured: z.boolean(), activeDevices: z.number().int().nonnegative(), lastDispatch: z.object({ createdAt: z.string().datetime(), sent: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), expired: z.number().int().nonnegative() }).strict().nullable() }).strict())
      .query(async () => getPushDiagnostics()),
    sendTest: adminOnly
      .output(z.object({ success: z.literal(true), sent: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), expired: z.number().int().nonnegative() }).strict())
      .mutation(async () => {
        const payload = { title: "WeekendVibes · notificação de teste", body: "A entrega de Web Push está configurada para este dispositivo.", url: "/", tag: "weekendvibes-test" } as const;
        try {
          const result = await sendPushNotification(payload);
          await recordPushDispatch({ dispatchType: "test", title: payload.title, ...result });
          return { success: true as const, ...result };
        } catch (error) {
          try { await recordPushDispatch({ dispatchType: "test", title: payload.title, sent: 0, failed: 1, expired: 0, errorMessage: error instanceof PushServiceConfigurationError ? "push_not_configured" : "push_dispatch_failed" }); } catch { /* best effort */ }
          throw new TRPCError({ code: error instanceof PushServiceConfigurationError ? "PRECONDITION_FAILED" : "SERVICE_UNAVAILABLE", message: error instanceof PushServiceConfigurationError ? "As chaves VAPID não estão configuradas." : "Não foi possível enviar a notificação de teste." });
        }
      }),
  }),
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => normalizeJsonForTransport(opts.ctx.user ? { ...opts.ctx.user, isAdmin: isAdminUser(opts.ctx.user) } : null)),
    logout: publicProcedure
      .output(z.object({ success: z.literal(true) }).strict())
      .mutation(({ ctx }) => {
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
        return { success: true } as const;
      }),
  }),
  heartbeat: router({
    health: router({
      updateSettings: adminOnly
        .input(heartbeatHealthSettingsOutput.omit({ environment: true, minRegressionSuccessRateDrop: true, maxRegressionP95IncreasePercent: true, warningRegressionPct: true, criticalRegressionPct: true }).extend({ environment: heartbeatEnvironmentInput, minRegressionSuccessRateDrop: z.number().min(0).max(1).optional(), maxRegressionP95IncreasePercent: z.number().min(0).max(500).optional(), warningRegressionPct: z.number().min(0).max(500).optional(), criticalRegressionPct: z.number().min(0).max(1000).optional() }).strict())
        .output(heartbeatHealthUpdateOutput)
        .mutation(({ ctx, input }) => updateHeartbeatHealthSettings({ ...input, changedByOpenId: ctx.user.openId })),
      exportSettingsHistory: adminOnly
        .input(z.object({ format: z.enum(["csv", "json"]), environment: heartbeatEnvironmentInput, adminOpenId: z.string().trim().min(1).max(160).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
        .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
        .mutation(({ ctx, input }) => createPersistentExportJob({ format: input.format, filters: { kind: "settings-history", environment: input.environment, from: input.from, to: input.to, adminOpenId: input.adminOpenId }, createdByOpenId: ctx.user.openId })),
    }),
    timeline: adminOnly
      .input(heartbeatTimelineInput)
      .output(heartbeatTimelinePageOutput)
      .query(({ input }) => listHeartbeatExecutionEvents(input)),
    summary: adminOnly
      .input(heartbeatExecutionIdInput)
      .output(heartbeatSummaryOutput)
      .query(({ input }) => getHeartbeatExecutionSummary(input.heartbeatExecutionId)),
    healthSettings: adminOnly
      .input(z.object({ environment: heartbeatEnvironmentInput.optional() }).strict())
      .output(heartbeatHealthSettingsOutput)
      .query(({ input }) => getHeartbeatHealthSettings(input.environment)),
    updateHealthSettings: adminOnly
      .input(heartbeatHealthSettingsOutput.omit({ environment: true, minRegressionSuccessRateDrop: true, maxRegressionP95IncreasePercent: true, warningRegressionPct: true, criticalRegressionPct: true }).extend({ environment: heartbeatEnvironmentInput, minRegressionSuccessRateDrop: z.number().min(0).max(1).optional(), maxRegressionP95IncreasePercent: z.number().min(0).max(500).optional(), warningRegressionPct: z.number().min(0).max(500).optional(), criticalRegressionPct: z.number().min(0).max(1000).optional() }).strict())
      .output(heartbeatHealthUpdateOutput)
      .mutation(({ ctx, input }) => updateHeartbeatHealthSettings({ ...input, changedByOpenId: ctx.user.openId })),
    recordEvent: adminOnly
      .input(z.object({ heartbeatExecutionId: z.string().trim().min(1).max(160), eventType: heartbeatEventTypeInput, sequence: z.number().int().nonnegative(), timestamp: z.string().datetime().optional(), durationMs: z.number().int().nonnegative().nullable().optional(), status: z.string().max(64).nullable().optional(), message: z.string().max(20000).nullable().optional(), metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional() }).strict())
      .output(z.object({ id: z.string(), heartbeatExecutionId: z.string(), sequence: z.number().int().nonnegative() }).strict())
      .mutation(({ input }) => recordHeartbeatExecutionEvent({ ...input, timestamp: input.timestamp ? new Date(input.timestamp) : undefined })),
    evaluateHealth: adminOnly
      .input(z.object({ heartbeatExecutionId: z.string().trim().min(1).max(160), status: z.enum(["running", "succeeded", "failed", "timeout", "unknown"]), durationMs: z.number().int().nonnegative().nullable(), errorMessage: z.string().max(5000).nullable().optional(), environment: heartbeatEnvironmentInput.optional() }).strict())
      .output(z.object({ heartbeatExecutionId: z.string(), settings: heartbeatHealthSettingsOutput, alerts: z.array(z.enum(["heartbeat_execution_failed", "heartbeat_duration_anomaly"])).max(2), evaluatedAt: z.string().datetime() }).strict())
      .mutation(({ input }) => evaluateHeartbeatHealth(input)),
    healthSettingsHistory: adminOnly
      .input(z.object({ environment: heartbeatEnvironmentInput, offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(50).default(20) }).strict())
      .output(heartbeatHealthHistoryOutput)
      .query(({ input }) => listHeartbeatHealthSettingsHistory(input)),
    exportSettingsHistory: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), environment: heartbeatEnvironmentInput, adminOpenId: z.string().trim().min(1).max(160).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
      .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
      .mutation(({ ctx, input }) => createPersistentExportJob({ format: input.format, filters: { kind: "settings-history", environment: input.environment, from: input.from, to: input.to, adminOpenId: input.adminOpenId }, createdByOpenId: ctx.user.openId })),
    incidents: router({
      listByRegression: adminOnly
        .input(z.object({ heartbeatExecutionId: z.string().trim().min(1).max(160), from: z.string().datetime().optional(), to: z.string().datetime().optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(100).default(25) }).strict())
        .output(heartbeatIncidentPageOutput)
        .query(({ input }) => listHeartbeatIncidentsByRegression(input)),
    }),
    executionStats: adminOnly
      .input(z.object({ from: z.string().datetime().optional(), to: z.string().datetime().optional(), environment: heartbeatEnvironmentInput.optional() }).strict())
      .output(heartbeatStatsOutput)
      .query(({ input }) => getHeartbeatExecutionStats(input)),
    compareExecutionStats: adminOnly
      .input(z.object({ first: heartbeatPeriodInput, second: heartbeatPeriodInput }).strict())
      .output(heartbeatCompareOutput)
      .query(({ input }) => compareHeartbeatExecutionStats(input)),
    evaluatePerformance: adminOnly
      .input(z.object({ heartbeatExecutionId: z.string().trim().min(1).max(160), successRate: z.number().min(0).max(1), p95DurationMs: z.number().int().nonnegative(), previousSuccessRate: z.number().min(0).max(1).optional(), previousP95DurationMs: z.number().int().nonnegative().optional(), environment: heartbeatEnvironmentInput.optional() }).strict())
      .output(heartbeatPerformanceOutput)
      .mutation(({ input }) => evaluateHeartbeatPerformance(input)),
    startStatsExport: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), first: heartbeatPeriodInput, second: heartbeatPeriodInput, environment: heartbeatEnvironmentInput.optional(), adminOpenId: z.string().trim().min(1).max(160).optional() }).strict())
      .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
      .mutation(({ ctx, input }) => createPersistentExportJob({ format: input.format, filters: { kind: "heartbeat-stats-comparison", first: input.first, second: input.second, environment: input.environment, adminOpenId: input.adminOpenId }, createdByOpenId: ctx.user.openId })),
    startTimelineExport: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), heartbeatExecutionId: z.string().trim().min(1).max(160), eventType: heartbeatEventTypeInput.optional(), environment: heartbeatEnvironmentInput.optional(), adminOpenId: z.string().trim().min(1).max(160).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
      .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
      .mutation(({ ctx, input }) => createPersistentExportJob({ format: input.format, filters: { kind: "heartbeat-timeline", heartbeatExecutionId: input.heartbeatExecutionId, eventType: input.eventType as HeartbeatEventType | undefined, environment: input.environment, adminOpenId: input.adminOpenId, from: input.from, to: input.to }, createdByOpenId: ctx.user.openId })),
    exportStatus: adminOnly
      .input(z.object({ jobId: z.string().min(16).max(128) }).strict())
      .output(z.object({ jobId: z.string(), status: z.enum(["queued", "processing", "completed", "failed", "cancelled", "expired"]), progress: z.number().int().min(0).max(100), fileName: z.string().nullable(), contentType: z.string().nullable(), error: z.string().nullable(), fileDeletePending: z.boolean() }).strict())
      .query(({ ctx, input }) => getPersistentExportJobStatus(input.jobId, ctx.user.openId)),
    exportDownload: adminOnly
      .input(z.object({ jobId: z.string().min(16).max(128) }).strict())
      .output(z.object({ fileName: z.string(), contentType: z.string(), downloadUrl: z.string() }).strict())
      .query(({ ctx, input }) => getPersistentExportDownload(input.jobId, ctx.user.openId)),
  }),
  adminRoutine: router({
    rolloverHour: adminOnly
      .output(z.object({ rolloverHour: z.number().int().min(0).max(23) }).strict())
      .query(async () => ({ rolloverHour: await getPublicFeedRolloverHour() })),
    setRolloverHour: adminOnly
      .input(z.object({ rolloverHour: z.number().int().min(0).max(23) }).strict())
      .output(z.object({ success: z.literal(true), rolloverHour: z.number().int().min(0).max(23) }).strict())
      .mutation(async ({ input }) => {
        try {
          const rolloverHour = await setPublicFeedRolloverHour(input.rolloverHour);
          return { success: true as const, rolloverHour };
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível salvar o horário de virada.");
        }
      }),
    status: adminOnly.query(async () =>
      normalizeJsonForTransport(await getWednesdayRoutineStatus())
    ),
    manualReview: router({
      list: adminOnly
        .input(manualReviewFiltersInput)
        .output(manualReviewPageOutput)
        .query(({ input }) => listManualReviewEvents(input)),
      metrics: adminOnly
        .output(manualReviewMetricsOutput)
        .query(() => getManualReviewMetrics()),
      expireStaleHighlights: adminOnly
        .input(z.object({}).strict())
        .output(z.object({ success: z.literal(true), expiredCount: z.number().int().nonnegative(), cutoff: z.string().datetime(), retentionDays: z.number().int().positive().max(90) }).strict())
        .mutation(async () => {
          try {
            const result = await expireStaleManualReviewHighlights();
            return { success: true as const, ...result };
          } catch (error) {
            return throwSanitizedAdminMutationError(error, "Não foi possível expirar destaques antigos.");
          }
        }),
      auditHistory: adminOnly
        .input(z.object({ eventId: z.number().int().positive(), limit: z.number().int().positive().max(100).default(50) }).strict())
        .output(manualReviewAuditHistoryOutput)
        .query(({ input }) => listManualReviewAuditHistory(input.eventId, input.limit)),
      update: adminOnly
        .input(manualReviewEventInput.extend({ id: z.number().int().positive() }).strict())
        .output(manualReviewEventOutput)
        .mutation(async ({ ctx, input }) => {
          const result = await updateManualReviewEvent({ ...(input as ManualReviewEventInput & { id: number }), changedByOpenId: ctx.user.openId });
          if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Evento pendente não encontrado." });
          return result;
        }),
      approve: adminOnly
        .input(z.object({ id: z.number().int().positive() }).strict())
        .output(manualReviewEventOutput)
        .mutation(async ({ ctx, input }) => {
          const result = await approveManualReviewEvent(input.id, ctx.user.openId);
          if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Evento pendente não encontrado." });
          return result;
        }),
      approveMany: adminOnly
        .input(manualReviewBulkInput)
        .output(manualReviewBulkOutput)
        .mutation(({ ctx, input }) => approveManualReviewEvents(input.ids, ctx.user.openId)),
      reject: adminOnly
        .input(z.object({ id: z.number().int().positive() }).strict())
        .output(manualReviewEventOutput)
        .mutation(async ({ ctx, input }) => {
          const result = await rejectManualReviewEvent(input.id, ctx.user.openId);
          if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Evento pendente não encontrado." });
          return result;
        }),
      undo: adminOnly
        .input(z.object({ id: z.number().int().positive() }).strict())
        .output(manualReviewEventOutput)
        .mutation(async ({ ctx, input }) => {
          const result = await undoManualReviewAction(input.id, ctx.user.openId);
          if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Evento da revisão não encontrado." });
          return result;
        }),
      undoMany: adminOnly
        .input(manualReviewBulkInput)
        .output(manualReviewBulkOutput)
        .mutation(({ ctx, input }) => undoManualReviewActions(input.ids, ctx.user.openId)),
      rejectMany: adminOnly
        .input(manualReviewBulkInput)
        .output(manualReviewBulkOutput)
        .mutation(({ ctx, input }) => rejectManualReviewEvents(input.ids, ctx.user.openId)),
    }),
    filteredStories: adminOnly
      .input(filteredStoriesFilterInput)
      .output(filteredStoriesPageOutput)
      .query(async ({ input }) => {
        return await listFilteredStoriesPage(input);
      }),
    filteredStoriesCsv: adminOnly
      .input(filteredStoriesFilterInput)
      .output(z.object({ fileName: z.string().min(1).max(180), contentType: z.literal("text/csv;charset=utf-8"), csv: z.string() }).strict())
      .query(async ({ input }) => ({ fileName: `stories-filtrados-${new Date().toISOString().slice(0, 10)}.csv`, contentType: "text/csv;charset=utf-8" as const, csv: buildFilteredStoriesCsv(await listAllFilteredStories(input)) })),
    startFilteredStoriesExport: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), filters: filteredStoriesFilterInput }).strict())
      .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
      .mutation(({ ctx, input }) => createPersistentExportJob({ ...input, createdByOpenId: ctx.user.openId })),
    filteredStoriesExportStatus: adminOnly
      .input(z.object({ jobId: z.string().min(16).max(128) }).strict())
      .output(z.object({ jobId: z.string(), status: z.enum(["queued", "processing", "completed", "failed", "cancelled", "expired"]), progress: z.number().int().min(0).max(100), fileName: z.string().nullable(), contentType: z.string().nullable(), error: z.string().nullable(), fileDeletePending: z.boolean() }).strict())
      .query(({ ctx, input }) => getPersistentExportJobStatus(input.jobId, ctx.user.openId)),
    filteredStoriesExportDownload: adminOnly
      .input(z.object({ jobId: z.string().min(16).max(128) }).strict())
      .output(z.object({ fileName: z.string(), contentType: z.string(), downloadUrl: z.string() }).strict())
      .query(({ ctx, input }) => getPersistentExportDownload(input.jobId, ctx.user.openId)),
    cancelFilteredStoriesExport: adminOnly
      .input(z.object({ jobId: z.string().min(16).max(128) }).strict())
      .output(z.object({ success: z.literal(true), jobId: z.string(), status: z.literal("cancelled") }).strict())
      .mutation(({ ctx, input }) => cancelPersistentExportJob(input.jobId, ctx.user.openId)),
    purgeFilteredStoriesExports: adminOnly
      .input(z.object({ before: z.string().datetime().optional() }).strict())
      .output(z.object({ success: z.literal(true), deletedJobs: z.number().int().nonnegative(), deletedFiles: z.number().int().nonnegative(), pendingFiles: z.number().int().nonnegative() }).strict())
      .mutation(({ input }) => purgePersistentExportJobs(input.before)),
    recoverFilteredStoriesExports: adminOnly
      .input(z.object({ limit: z.number().int().positive().max(20).default(5) }).strict())
      .output(z.object({ success: z.literal(true), recovered: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() }).strict())
      .mutation(({ input }) => recoverOrphanedExportJobs(input.limit)),
    exportHistory: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]).optional(), status: z.enum(["queued", "processing", "completed", "failed", "cancelled", "expired"]).optional(), from: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(), to: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(50).default(20) }).strict())
      .output(exportHistoryPageOutput)
      .query(({ ctx, input }) => listExportHistory({ ...input, ownerOpenId: ctx.user.openId })),
    exportJobsMetricsTrend: adminOnly
      .input(z.object({ windowDays: z.number().int().min(1).max(90).default(30) }).strict())
      .output(z.object({ windowDays: z.number().int().positive(), points: z.array(z.object({ bucketStart: z.string().datetime(), pendingDelete: z.number().int().nonnegative(), expiredLeases: z.number().int().nonnegative() }).strict()).max(90) }).strict())
      .query(({ input }) => getExportJobsMetricsTrend(input.windowDays)),
    exportJobAlertDetail: adminOnly
      .input(z.object({ alertId: z.string().trim().min(1).max(128) }).strict())
      .output(z.object({ alert: z.object({ id: z.string(), type: z.string(), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), message: z.string(), createdAt: z.string().datetime(), resolvedAt: z.string().datetime().nullable() }).strict(), affectedJobs: z.array(z.object({ jobId: z.string(), status: z.string(), recoveryAttempts: z.number().int().nonnegative(), leaseExpiresAt: z.string().datetime().nullable(), fileDeletePending: z.boolean() }).strict()).max(100), timeline: z.array(z.object({ event: z.enum(["created", "lease_expired", "recovered", "retry_exhausted", "cancelled", "expired", "file_delete_pending"]), occurredAt: z.string().datetime(), jobId: z.string().nullable(), message: z.string() }).strict()).max(200) }).strict())
      .query(({ ctx, input }) => getExportJobAlertDetail(input.alertId, ctx.user.openId)),
    exportJobsAlertSettings: adminOnly
      .input(z.object({ environment: z.enum(["development", "preview", "production"]) }).strict())
      .output(z.object({ environment: z.enum(["development", "preview", "production"]), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), growthThreshold: z.number().int().min(1).max(100000), minimumQueueSize: z.number().int().nonnegative().max(100000), consecutiveWindows: z.number().int().min(1).max(10) }).strict())
      .query(({ input }) => getExportJobsAlertSettings(input.environment)),
    updateExportJobsAlertSettings: adminOnly
      .input(z.object({ environment: z.enum(["development", "preview", "production"]), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), growthThreshold: z.number().int().min(1).max(100000), minimumQueueSize: z.number().int().nonnegative().max(100000), consecutiveWindows: z.number().int().min(1).max(10) }).strict())
      .output(z.object({ environment: z.enum(["development", "preview", "production"]), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), growthThreshold: z.number().int().min(1).max(100000), minimumQueueSize: z.number().int().nonnegative().max(100000), consecutiveWindows: z.number().int().min(1).max(10) }).strict())
      .mutation(({ ctx, input }) => updateExportJobsAlertSettings({ ...input, changedByOpenId: ctx.user.openId })),
    exportJobsAlertSettingsHistory: adminOnly
      .input(z.object({ environment: z.enum(["development", "preview", "production"]), offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(50).default(20) }).strict())
      .output(z.object({ items: z.array(z.object({ id: z.string(), environment: z.enum(["development", "preview", "production"]), previousValue: z.string(), nextValue: z.string(), changedByOpenId: z.string(), changedAt: z.string().datetime() }).strict()).max(50), offset: z.number().int().nonnegative(), limit: z.number().int().positive(), hasNextPage: z.boolean() }).strict())
      .query(({ ctx, input }) => listExportJobsAlertSettingsHistory({ ...input, ownerOpenId: ctx.user.openId })),
    exportJobsMetricsTrendBucket: adminOnly
      .input(z.object({ from: z.string().datetime(), to: z.string().datetime() }).strict())
      .output(z.object({ from: z.string().datetime(), to: z.string().datetime(), jobs: z.array(z.object({ jobId: z.string(), status: z.string(), recoveryAttempts: z.number().int().nonnegative(), leaseExpiresAt: z.string().datetime().nullable(), fileDeletePending: z.boolean() }).strict()).max(100), alerts: z.array(z.object({ id: z.string(), alertType: z.string(), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), title: z.string(), message: z.string(), isResolved: z.boolean(), createdAt: z.string().datetime(), updatedAt: z.string().datetime() }).strict()).max(100) }).strict())
      .query(({ ctx, input }) => getExportJobsTrendBucket({ ...input, ownerOpenId: ctx.user.openId })),
    exportJobsAlertEfficiency: adminOnly
      .input(z.object({ windowDays: z.number().int().min(1).max(90).default(30) }).strict())
      .output(z.object({ windowDays: z.number().int().positive(), total: z.number().int().nonnegative(), resolved: z.number().int().nonnegative(), resolutionRate: z.number().min(0).max(1), averageAgeMs: z.number().nonnegative(), openCount: z.number().int().nonnegative(), pausedCount: z.number().int().nonnegative(), expiredLeases: z.number().int().nonnegative() }).strict())
      .query(({ ctx, input }) => getExportJobsAlertEfficiency({ ...input, ownerOpenId: ctx.user.openId })),
    exportJobsAlertEfficiencyCompare: adminOnly
      .input(z.object({ first: z.object({ from: z.string().datetime(), to: z.string().datetime() }).strict(), second: z.object({ from: z.string().datetime(), to: z.string().datetime() }).strict() }).strict())
      .output(z.object({ first: z.object({ from: z.string().datetime(), to: z.string().datetime(), total: z.number().int().nonnegative(), resolved: z.number().int().nonnegative(), resolutionRate: z.number().min(0).max(1), averageAgeMs: z.number().nonnegative(), openCount: z.number().int().nonnegative(), pausedCount: z.number().int().nonnegative() }).strict(), second: z.object({ from: z.string().datetime(), to: z.string().datetime(), total: z.number().int().nonnegative(), resolved: z.number().int().nonnegative(), resolutionRate: z.number().min(0).max(1), averageAgeMs: z.number().nonnegative(), openCount: z.number().int().nonnegative(), pausedCount: z.number().int().nonnegative() }).strict(), delta: z.object({ total: z.number().int(), resolved: z.number().int(), resolutionRate: z.number().nullable(), averageAgeMs: z.number().nullable(), openCount: z.number().int() }).strict() }).strict())
      .query(({ ctx, input }) => compareExportJobsEfficiency({ ...input, ownerOpenId: ctx.user.openId })),
    exportJobsAlertEfficiencyTrend: adminOnly
      .input(z.object({ windowDays: z.number().int().min(1).max(90).default(30) }).strict())
      .output(z.object({ windowDays: z.number().int().positive(), points: z.array(z.object({ bucketStart: z.string().datetime(), total: z.number().int().nonnegative(), resolved: z.number().int().nonnegative(), resolutionRate: z.number().min(0).max(1), averageAgeMs: z.number().nonnegative() }).strict()).max(90) }).strict())
      .query(({ input }) => getExportJobsAlertEfficiencyTrend(input.windowDays)),
    exportJobsMetrics: adminOnly
      .input(z.object({ windowHours: z.number().int().positive().max(720).default(24) }).strict())
      .output(z.object({ windowHours: z.number().int().positive(), total: z.number().int().nonnegative(), queued: z.number().int().nonnegative(), processing: z.number().int().nonnegative(), completed: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), cancelled: z.number().int().nonnegative(), expired: z.number().int().nonnegative(), expiredLeases: z.number().int().nonnegative(), recoveryExhausted: z.number().int().nonnegative(), orphaned: z.number().int().nonnegative(), fileDeletePending: z.number().int().nonnegative(), fileDeletePendingPrevious: z.number().int(), fileDeletePendingGrowth: z.number() }).strict())
      .query(({ input }) => getExportJobsMetrics(input.windowHours)),
    exportJobsPendingDeletion: adminOnly
      .input(z.object({ limit: z.number().int().positive().max(50).default(20) }).strict())
      .output(z.object({ items: z.array(z.object({ jobId: z.string(), hasFile: z.boolean(), expiresAt: z.string() }).strict()).max(50) }).strict())
      .query(async ({ input }) => ({ items: await listPendingFileDeleteQueue(input.limit) })),
    evaluateExportJobsAlerts: adminOnly
      .input(z.object({ windowHours: z.number().int().positive().max(720).default(24) }).strict())
      .output(z.object({ metrics: z.object({ windowHours: z.number().int().positive(), total: z.number().int().nonnegative(), queued: z.number().int().nonnegative(), processing: z.number().int().nonnegative(), completed: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), cancelled: z.number().int().nonnegative(), expired: z.number().int().nonnegative(), expiredLeases: z.number().int().nonnegative(), recoveryExhausted: z.number().int().nonnegative(), orphaned: z.number().int().nonnegative(), fileDeletePending: z.number().int().nonnegative() }).strict(), alerts: z.array(z.string()).max(10) }).strict())
      .query(({ input }) => evaluateExportJobsOperationalAlerts(input.windowHours)),
    exportJobsEfficiencyBucket: adminOnly
      .input(z.object({ from: z.string().datetime(), to: z.string().datetime() }).strict())
      .output(z.object({ from: z.string().datetime(), to: z.string().datetime(), total: z.number().int().nonnegative(), resolved: z.number().int().nonnegative(), resolutionRate: z.number().min(0).max(1), averageAgeMs: z.number().nonnegative(), openCount: z.number().int().nonnegative(), snapshots: z.array(z.object({ snapshotId: z.string(), queueSize: z.number().int().nonnegative(), queueGrowth: z.number().int(), decision: z.enum(["NO_ALERT", "ALERT_CREATED", "DEDUPLICATED"]), evaluatedAt: z.string().datetime() }).strict()).max(100) }).strict())
      .query(({ ctx, input }) => getExportJobsEfficiencyBucket({ ...input, ownerOpenId: ctx.user.openId })),
    exportAlertEvaluationSnapshots: adminOnly
      .input(z.object({ environment: z.enum(["development", "preview", "production"]).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(100).default(25) }).strict())
      .output(z.object({ items: z.array(z.object({ snapshotId: z.string(), environment: z.enum(["development", "preview", "production"]), windowStartedAt: z.string().datetime(), windowEndedAt: z.string().datetime(), queueSize: z.number().int().nonnegative(), previousQueueSize: z.number().int().nonnegative(), queueGrowth: z.number().int(), expiredLeases: z.number().int().nonnegative(), orphanedJobs: z.number().int().nonnegative(), growthThreshold: z.number().int().positive(), minimumQueueSize: z.number().int().nonnegative(), consecutiveWindows: z.number().int().positive(), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), decision: z.enum(["NO_ALERT", "ALERT_CREATED", "DEDUPLICATED"]), evaluatedByOpenId: z.string(), heartbeatExecutionId: z.string().nullable(), evaluatedAt: z.string().datetime() }).strict()).max(100), offset: z.number().int().nonnegative(), limit: z.number().int().positive(), hasNextPage: z.boolean() }).strict())
      .query(({ input }) => listExportAlertEvaluationSnapshots(input)),
    exportAlertEvaluationSnapshotsExportAsync: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), environment: z.enum(["development", "preview", "production"]).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
      .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
      .mutation(({ ctx, input }) => createPersistentExportJob({ format: input.format, filters: { kind: "alert-snapshots", environment: input.environment, from: input.from, to: input.to }, createdByOpenId: ctx.user.openId })),
    exportAlertEvaluationSnapshotsExport: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), environment: z.enum(["development", "preview", "production"]).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
      .output(z.object({ fileName: z.string(), contentType: z.string(), content: z.string() }).strict())
      .query(async ({ input }) => {
        const page = await listExportAlertEvaluationSnapshots({ ...input, offset: 0, limit: 100 });
        const rows = page.items;
        const content = input.format === "json" ? JSON.stringify(rows) : ["snapshotId,environment,windowStartedAt,windowEndedAt,queueSize,queueGrowth,severity,decision,evaluatedByOpenId,evaluatedAt", ...rows.map(row => [row.snapshotId, row.environment, row.windowStartedAt, row.windowEndedAt, row.queueSize, row.queueGrowth, row.severity, row.decision, row.evaluatedByOpenId, row.evaluatedAt].map(value => `"${String(value).replaceAll('"', '""')}"`).join(","))].join("\\r\\n");
        return { fileName: `export-alert-snapshots-${new Date().toISOString().slice(0, 10)}.${input.format}`, contentType: input.format === "json" ? "application/json" : "text/csv;charset=utf-8", content };
      }),
    exportAlertSettingsHistoryExportAsync: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), environment: z.enum(["development", "preview", "production"]), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
      .output(z.object({ jobId: z.string().min(16).max(128), status: z.literal("queued"), progress: z.literal(0) }).strict())
      .mutation(({ ctx, input }) => createPersistentExportJob({ format: input.format, filters: { kind: "settings-history", environment: input.environment, from: input.from, to: input.to }, createdByOpenId: ctx.user.openId })),
    exportAlertSettingsHistoryExport: adminOnly
      .input(z.object({ format: z.enum(["csv", "json"]), environment: z.enum(["development", "preview", "production"]) }).strict())
      .output(z.object({ fileName: z.string(), contentType: z.string(), content: z.string() }).strict())
      .query(async ({ input, ctx }) => {
        const page = await listExportJobsAlertSettingsHistory({ environment: input.environment, offset: 0, limit: 50, ownerOpenId: ctx.user.openId });
        const content = input.format === "json" ? JSON.stringify(page.items) : ["id,environment,previousValue,nextValue,changedByOpenId,changedAt", ...page.items.map(row => [row.id, row.environment, row.previousValue, row.nextValue, row.changedByOpenId, row.changedAt].map(value => `"${String(value).replaceAll('"', '""')}"`).join(","))].join("\\r\\n");
        return { fileName: `export-alert-settings-${new Date().toISOString().slice(0, 10)}.${input.format}`, contentType: input.format === "json" ? "application/json" : "text/csv;charset=utf-8", content };
      }),
    filteredStoriesJson: adminOnly
      .input(filteredStoriesFilterInput)
      .output(z.object({ fileName: z.string().min(1).max(180), contentType: z.literal("application/json"), json: z.string() }).strict())
      .query(async ({ input }) => ({ fileName: `stories-filtrados-${new Date().toISOString().slice(0, 10)}.json`, contentType: "application/json" as const, json: JSON.stringify(await listAllFilteredStories(input)) })),
    filteredStoryDetail: adminOnly
      .input(z.object({ storyId: z.string().trim().min(1).max(500) }).strict())
      .output(z.object({ story: filteredStoryOutput.nullable(), history: z.array(filteredStoryAuditOutput).max(100) }).strict())
      .query(({ input }) => getFilteredStoryDetail(input.storyId)),
    filteredStoryAuditHistory: adminOnly
      .input(z.object({ storyId: z.string().trim().min(1).max(500), offset: z.number().int().nonnegative().default(0), limit: z.number().int().positive().max(50).default(20) }).strict())
      .output(filteredStoryAuditPageOutput)
      .query(({ input }) => listFilteredStoryAuditPage(input.storyId, input.offset, input.limit)),
    sources: adminOnly
      .output(z.object({ sources: z.array(z.string().min(1).max(160)).max(80) }).strict())
      .query(() => ({ sources: getIngestionChunkSources() })),
    runSource: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(160), dryRun: z.boolean().default(false), storiesOnly: z.boolean().default(false) }).strict())
      .output(ingestionChunkOutput)
      .mutation(async ({ input }) => {
        const startedAt = Date.now();
        const configIssue = input.sourceKey === "instagram" && !shouldUseSandboxMocks()
          ? getInstagramManualConfigIssue({ storiesOnly: input.storiesOnly })
          : null;
        if (configIssue) {
          throw new TRPCError({
            code: "UNPROCESSABLE_CONTENT",
            message: configIssue.message,
            cause: configIssue.code,
          });
        }
        try {
          if (input.sourceKey === "instagram" && !input.dryRun && !shouldUseSandboxMocks()) {
            const accepted = await reprocessIngestionSource("instagram");
            const acceptedRunId = "runId" in accepted ? accepted.runId : undefined;
            if ("accepted" in accepted && accepted.accepted && acceptedRunId) {
              return { ok: true as const, sourceKey: "instagram", dryRun: false, status: "queued" as const, read: 0, added: 0, updated: 0, ignored: 0, errors: [], durationMs: Math.max(0, Date.now() - startedAt), accepted: true as const, runId: acceptedRunId };
            }
            if (accepted.ok === false) {
              const message = "error" in accepted ? accepted.error : "Não foi possível iniciar a ingestão do Instagram.";
              if (isInstagramConfigurationError(message)) throw new TRPCError({ code: "UNPROCESSABLE_CONTENT", message: "Configuração da integração Instagram/Apify ausente ou inválida." });
              return { ok: false as const, sourceKey: "instagram", dryRun: false, status: "failed" as const, message: message.slice(0, 240), errors: ["A ingestão do Instagram não pôde ser iniciada."], durationMs: Math.max(1, Date.now() - startedAt) };
            }
          }
          const raw = await runIngestionSourceChunk(input);
          const durationMs = Date.now() - startedAt;
          const result = raw.result && typeof raw.result === "object" ? raw.result as Record<string, unknown> : {};
          const report = Array.isArray(result.sourceReports) ? result.sourceReports[0] as Record<string, unknown> | undefined : undefined;
          const errors = Array.isArray(report?.errors) ? report.errors.slice(0, 20).map(error => String(error && typeof error === "object" && "message" in error ? (error as { message?: unknown }).message ?? "Falha sanitizada" : error).slice(0, 240)) : [];
          const read = Number(report?.read ?? result.read ?? result.receivedPosts ?? result.discovered ?? 0);
          const added = Number(report?.added ?? result.added ?? result.imported ?? 0);
          const updated = Number(report?.updated ?? result.updated ?? 0);
          const ignored = Number(report?.ignored ?? result.ignored ?? result.filtered ?? 0);
          const queued = result.status === "QUEUED";
          const status = queued ? "queued" : errors.length > 0 || result.skipped === true ? "partial" : "succeeded";
          const rawSampling = result.dryRunSampling;
          const dryRunSampling = rawSampling && typeof rawSampling === "object"
            ? { sourceKey: String((rawSampling as { sourceKey?: unknown }).sourceKey ?? raw.sourceKey).slice(0, 160), limit: Math.max(1, Math.trunc(Number((rawSampling as { limit?: unknown }).limit ?? 1))), discovered: Math.max(0, Math.trunc(Number((rawSampling as { discovered?: unknown }).discovered ?? 0))), inspected: Math.max(0, Math.trunc(Number((rawSampling as { inspected?: unknown }).inspected ?? 0))) }
            : undefined;
          return { ok: true as const, sourceKey: raw.sourceKey, dryRun: raw.dryRun, status, read: Math.max(0, Math.trunc(read)), added: Math.max(0, Math.trunc(added)), updated: Math.max(0, Math.trunc(updated)), ignored: Math.max(0, Math.trunc(ignored)), errors, durationMs, sandboxRestricted: result.sandboxRestricted === true, previewMock: result.previewMock === true, dryRunSampling };
        } catch (error) {
          if (error instanceof TRPCError && error.code === "UNPROCESSABLE_CONTENT") throw error;
          const message = error instanceof Error ? error.message : "Falha interna ao processar a fonte.";
          if (input.sourceKey === "instagram" && isInstagramConfigurationError(message)) {
            throw new TRPCError({
              code: "UNPROCESSABLE_CONTENT",
              message: "Configuração da integração Instagram/Apify ausente ou inválida.",
            });
          }
          const sandboxRestricted = isSandboxRestrictedError(error);
          if (sandboxRestricted && shouldUseSandboxMocks()) return { ok: true as const, sourceKey: input.sourceKey, dryRun: input.dryRun, status: "SANDBOX_RESTRICTED" as const, read: 0, added: 0, updated: 0, ignored: 0, errors: ["Fonte restrita no ambiente de preview; fallback sandbox aplicado."], durationMs: Math.max(1, Date.now() - startedAt), sandboxRestricted: true, previewMock: true };
          return { ok: false as const, sourceKey: input.sourceKey, dryRun: input.dryRun, status: "failed" as const, message: sandboxRestricted ? "SANDBOX_RESTRICTED: fonte externa bloqueada no ambiente de preview." : message.replace(/https?:\/\/[^\s]+/gi, "fonte pública").slice(0, 240), errors: [sandboxRestricted ? "Fonte restrita no ambiente de preview do Manus." : "A fonte não pôde ser processada nesta etapa."], durationMs: Math.max(1, Date.now() - startedAt), sandboxRestricted };
        }
      }),
    syncStories: adminOnly
      .input(z.object({}).strict())
      .output(storiesSyncOutput)
      .mutation(async () => {
        try {
          await runIngestionSourceChunk({ sourceKey: "instagram", dryRun: false, storiesOnly: true });
        } catch {
          // O processamento já registra a falha; o acknowledgement permanece serializável.
        }
        return { success: true as const };
      }),
    updateOcrText: adminOnly
      .input(z.object({ runId: z.number().int().positive(), entryIndex: z.number().int().nonnegative().max(24), ocrText: z.string().max(5000) }).strict())
      .output(ocrEditOutput)
      .mutation(async ({ input, ctx }) => {
        try {
          return await updateIngestionRunOcrText({ ...input, changedByOpenId: String(ctx.user.openId ?? ctx.user.name ?? "admin") });
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível salvar a revisão do OCR.");
        }
      }),
    reprocessOcr: adminOnly
      .input(z.object({ runId: z.number().int().positive(), entryIndex: z.number().int().nonnegative().max(24) }).strict())
      .output(ocrEditOutput)
      .mutation(async ({ input, ctx }) => {
        try {
          return await reprocessIngestionRunOcr({ ...input, changedByOpenId: String(ctx.user.openId ?? ctx.user.name ?? "admin") });
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível reprocessar o OCR.");
        }
      }),
    approveFilteredStory: adminOnly
      .input(z.object({ runId: z.number().int().positive(), storyId: z.string().trim().min(1).max(500) }).strict())
      .output(z.object({ success: z.literal(true), runId: z.number().int().positive(), storyId: z.string(), status: z.literal("approved"), approvedBy: z.string().min(1).max(160), approvedAt: z.string() }).strict())
      .mutation(async ({ input, ctx }) => {
        try {
          return await approveFilteredInstagramStory({ runId: input.runId, storyId: input.storyId, approvedBy: String(ctx.user.openId ?? ctx.user.name ?? "admin") });
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível aprovar o Story filtrado.");
        }
      }),
    runNow: adminOnly.output(adminRoutineOutput).mutation(async () => {
      try {
        const result = await queueWednesdayRoutineNow();
        return {
          ok: true as const,
          accepted: true as const,
          runId: result.runId,
          startedAt: result.startedAt,
          status: "running" as const,
        };
      } catch (error) {
        return throwSanitizedAdminMutationError(error, "Não foi possível iniciar a ingestão manual.");
      }
    }),
  }),
  locationAliases: router({
    list: adminOnly.query(async () =>
      normalizeJsonForTransport(await listLocationAliases(undefined, true))
    ),
    create: adminOnly
      .input(
        z.object({
          alias: z.string().trim().min(2).max(180),
          canonicalName: z.string().trim().min(2).max(180),
          city: z.enum(["Santos", "Guarujá"]),
        })
      )
      .output(mutationAckOutput)
      .mutation(async ({ input }) => {
        await createLocationAlias(input);
        return { ok: true as const };
      }),
    update: adminOnly
      .input(
        z.object({
          id: z.number().int().positive(),
          alias: z.string().trim().min(2).max(180),
          canonicalName: z.string().trim().min(2).max(180),
          city: z.enum(["Santos", "Guarujá"]),
          isActive: z.boolean(),
        })
      )
      .output(mutationAckOutput)
      .mutation(async ({ input }) => {
        await updateLocationAlias(input.id, input);
        return { ok: true as const, id: input.id };
      }),
    remove: adminOnly
      .input(z.object({ id: z.number().int().positive() }))
      .output(aliasRemoveOutput)
      .mutation(async ({ input }) => {
        await deleteLocationAlias(input.id);
        return { success: true as const, deletedId: String(input.id) };
    }),
  }),
  venues: router({
    page: publicProcedure.input(z.object({ slug: z.string().trim().min(2).max(180).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) })).query(async ({ input }) => normalizeJsonForTransport(await getVenuePageData(input.slug))),
    list: publicProcedure.query(async () =>
      normalizeJsonForTransport(await listActiveVenueCatalog())
    ),
  }),
  circuitBreaker: router({
    statuses: adminOnly.query(async () =>
      normalizeJsonForTransport(await listCircuitBreakerStatuses(undefined, true))
    ),
    resetActive: adminOnly
      .output(z.object({ success: z.literal(true), resetCount: z.number().int().nonnegative(), sourceKeys: z.array(z.string().min(1).max(120)).max(100) }).strict())
      .mutation(async () => {
        try {
          const result = await resetActiveIngestionSourceCircuitBreakers();
          return { success: true as const, resetCount: result.resetCount, sourceKeys: result.sourceKeys };
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível resetar o Circuit Breaker das fontes ativas.");
        }
      }),
    reactivateAndTest: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120) }).strict())
      .output(z.object({ success: z.boolean(), sourceKey: z.string().min(1).max(120), status: z.enum(["reactivated", "test_failed", "sandbox_restricted"]), read: z.number().int().nonnegative(), persisted: z.number().int().nonnegative(), message: z.string().max(240) }).strict())
      .mutation(async ({ input }) => {
        try {
          const result = await runIngestionSourceChunk({ sourceKey: input.sourceKey, dryRun: true });
          const payload = result && typeof result === "object" && "result" in result ? (result as { result?: unknown }).result : result;
          const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
          const sandboxRestricted = value.sandboxRestricted === true || value.previewMock === true || value.status === "SANDBOX_RESTRICTED";
          const read = Number(value.read ?? value.receivedPosts ?? value.discovered ?? 0);
          const persisted = Number(value.persisted ?? value.imported ?? 0);
          if (sandboxRestricted) return { success: false, sourceKey: input.sourceKey, status: "sandbox_restricted" as const, read: Math.max(0, Math.trunc(read)), persisted: Math.max(0, Math.trunc(persisted)), message: "O teste não foi concluído porque o ambiente está restrito ao sandbox." };
          await reactivateIngestionSourceCircuitBreaker(input.sourceKey);
          return { success: true, sourceKey: input.sourceKey, status: "reactivated" as const, read: Math.max(0, Math.trunc(read)), persisted: Math.max(0, Math.trunc(persisted)), message: "Teste concluído; fonte reativada para o próximo ciclo." };
        } catch (error) {
          return { success: false, sourceKey: input.sourceKey, status: "test_failed" as const, read: 0, persisted: 0, message: String(error instanceof Error ? error.message : error).replace(/https?:\/\/[^\s]+/gi, "fonte externa").replace(/[\\r\\n\\t]+/g, " ").slice(0, 240) || "Teste de conexão falhou." };
        }
      }),
  }),
  collisionReview: router({
    list: adminOnly
      .input(
        z
          .object({ limit: z.number().int().min(1).max(100).optional() })
          .optional()
      )
      .query(async ({ input }) =>
        normalizeJsonForTransport(
          await listPotentialEventCollisions(input?.limit ?? 100)
        )
      ),
    diagnostics: adminOnly
      .input(z.object({ limit: z.number().int().min(1).max(100).optional() }).optional())
      .output(z.object({
        scanned: z.number().int().nonnegative(),
        sourceUrlGroups: z.array(z.object({ key: z.string(), count: z.number().int().min(2), records: z.array(z.object({ table: z.enum(["events", "discoveredEventCandidates"]), id: z.number().int().positive(), title: z.string(), sourceUrl: z.string().nullable(), eventDate: z.string().datetime(), locationName: z.string().nullable(), city: z.string(), status: z.string() }).strict()) }).strict()),
        identityGroups: z.array(z.object({ key: z.string(), count: z.number().int().min(2), records: z.array(z.object({ table: z.enum(["events", "discoveredEventCandidates"]), id: z.number().int().positive(), title: z.string(), sourceUrl: z.string().nullable(), eventDate: z.string().datetime(), locationName: z.string().nullable(), city: z.string(), status: z.string() }).strict()) }).strict()),
      }).strict())
      .query(async ({ input }) => normalizeJsonForTransport(await listExactDuplicateDiagnostics(input?.limit ?? 100)) as unknown as {
        scanned: number;
        sourceUrlGroups: Array<{ key: string; count: number; records: Array<{ table: "events" | "discoveredEventCandidates"; id: number; title: string; sourceUrl: string | null; eventDate: string; locationName: string | null; city: string; status: string }> }>;
        identityGroups: Array<{ key: string; count: number; records: Array<{ table: "events" | "discoveredEventCandidates"; id: number; title: string; sourceUrl: string | null; eventDate: string; locationName: string | null; city: string; status: string }> }>;
      }),
    resolveMany: adminOnly
      .input(
        z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) })
      )
      .output(adminBatchMutationOutput)
      .mutation(async ({ input }) => {
        try {
          const result = await deleteEvents(input.ids);
          return {
            success: true as const,
            count: Number(result.deleted),
            ids: result.deletedIds.map(id => String(id)),
          };
        } catch (error) {
          return throwSanitizedAdminMutationError(
            error,
            "Não foi possível resolver as colisões."
          );
        }
      }),
  }),
  ingestionReports: router({
    schemaDiagnostics: adminOnly
      .output(z.array(z.object({ table: z.string(), tableExists: z.boolean(), expected: z.array(z.string()), present: z.array(z.string()), missing: z.array(z.string()), compatible: z.boolean() }).strict()).length(3))
      .query(async () => {
        try {
          return await getOperationalSchemaDiagnostics();
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          const diagnostic = getDatabaseErrorDiagnostic(error);
          console.error("[Admin reports] schema diagnostics failed", {
            diagnostic,
            message: error instanceof Error ? error.message.slice(0, 240) : "unknown error",
          });
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: `O diagnóstico do schema PostgreSQL está indisponível (${diagnostic}).`,
            cause: error,
          });
        }
      }),
    apifyDailyUsage: adminOnly
      .output(z.object({ dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), requestCount: z.number().int().nonnegative(), dailyLimit: z.number().int().positive(), remaining: z.number().int().nonnegative(), isLimitReached: z.boolean(), nextReleaseAt: z.string().datetime(), persistence: z.boolean() }).strict())
      .query(() => getApifyDailyUsageStatus()),
    setApifyDailyLimit: adminOnly
      .input(z.object({ dailyLimit: z.number().int().min(1).max(100) }).strict())
      .output(z.object({ success: z.literal(true), dailyLimit: z.number().int().min(1).max(100) }).strict())
      .mutation(async ({ input }) => {
        try {
          return { success: true as const, dailyLimit: await setApifyDailyRequestLimit(input.dailyLimit) };
        } catch {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Não foi possível salvar o limite diário da Apify." });
        }
      }),
    logs: adminOnly
      .input(
        z
          .object({ limit: z.number().int().min(10).max(120).optional() })
          .optional()
      )
      .output(ingestionLogsOutput)
      .query(({ input }) => listIngestionLogs(input?.limit ?? 80)),
    summary: adminOnly
      .input(
        z
          .object({
            size: z.number().int().min(1).max(50).optional(),
            periodDays: z
              .union([z.literal(7), z.literal(15), z.literal(30), z.literal(90), z.literal("all")])
              .optional(),
            routine: z
              .enum(["instagram-agenda", "public-agenda", "manual-reprocess"])
              .optional(),
            status: z
              .enum(["running", "succeeded", "partial", "failed"])
              .optional(),
            trigger: z.enum(["manual", "scheduled"]).optional(),
            runId: z.number().int().positive().optional(),
            sourceKey: z.string().trim().max(255).optional(),
            executionKind: z.enum(["all", "real", "simulated"]).optional(),
            telemetryCategory: z.enum(["success", "parser", "waf", "network", "meta_invalid_user"]).optional(),
          })
          .optional()
      )
      .query(async ({ input }) => {
        try {
          return await listIngestionReport(input?.size ?? 20, {
            periodDays: input?.periodDays,
            routine: input?.routine,
            status: input?.status,
            trigger: input?.trigger,
            runId: input?.runId,
            sourceKey: input?.sourceKey,
            executionKind: input?.executionKind,
            telemetryCategory: input?.telemetryCategory,
          });
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          const diagnostic = getDatabaseErrorDiagnostic(error);
          console.error(
            "[Admin reports] summary query failed",
            getDatabaseErrorLogContext(error),
          );
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: `O relatório operacional está temporariamente indisponível por falha na consulta (${diagnostic}). Tente novamente em instantes.`,
            cause: error,
          });
        }
      }),
    geocoding: adminOnly.query(async () =>
      normalizeJsonForTransport(await listGeocodingSummary())
    ),
    telemetry: adminOnly.query(async () => {
      try {
        const report = await listIngestionReport(50, { periodDays: 7 });
        return { sourceTelemetry: sourceTelemetryOutput.parse(report.sourceTelemetry) };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        const diagnostic = getDatabaseErrorLogContext(error);
        console.error("[Admin reports] telemetry query failed", diagnostic);
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: `A telemetria operacional está temporariamente indisponível por falha na consulta (${diagnostic.diagnostic}). Tente novamente em instantes.`,
          cause: error,
        });
      }
    }),
    brandMonitoring: adminOnly
      .output(z.array(z.object({ id: z.number().int().positive(), name: z.string(), slug: z.string(), platforms: z.array(z.string()), cities: z.array(z.string()), matchTerms: z.array(z.string()), isActive: z.boolean(), editionsDetected: z.number().int().nonnegative(), rescrapes: z.number().int().nonnegative(), latestEditionDate: z.string().datetime().nullable(), lastDetectedAt: z.string().datetime().nullable() }).strict()))
      .query(() => getBrandMonitoringMetrics()),
    dryRun: adminOnly.output(dryRunOutput).mutation(async () => {
      try {
        return normalizeJsonForTransport(await runDryRun());
      } catch {
        return {
          dryRun: false as const,
          success: false as const,
          message: "Falha interna ao conectar com as fontes.",
          details: [],
        };
      }
    }),
    reprocess: adminOnly
      .input(z.object({ sourceKey: z.enum(["public", "instagram"]) }))
      .output(reprocessOutput)
      .mutation(async ({ input }) => {
        try {
          const result = await reprocessIngestionSource(input.sourceKey);
          const error =
            "error" in result && typeof result.error === "string"
              ? result.error.slice(0, 240)
              : null;
          return {
            ...result,
            accepted: "accepted" in result && result.accepted === true,
            error,
          };
        } catch (e) {
          if (input.sourceKey === "instagram" && shouldUseSandboxMocks()) {
            return { success: true as const, status: "SANDBOX_RESTRICTED" as const, read: 0, persisted: 0 };
          }
          return {
            ok: false as const,
            sourceKey: input.sourceKey,
            routine:
              input.sourceKey === "instagram"
                ? ("instagram-agenda" as const)
                : ("manual-reprocess" as const),
            imported: 0,
            counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 },
            degraded: false,
            accepted: false,
            error: "Falha ao iniciar a execução manual",
          };
        }
      }),
    mockSettings: adminOnly.query(() => getSandboxMockSettings()),
    setMockSettings: adminOnly
      .input(z.object({ allowSandboxMocks: z.boolean() }).strict())
      .output(z.object({ allowSandboxMocks: z.boolean(), environment: z.enum(["preview", "production"]) }).strict())
      .mutation(({ input }) => setSandboxMocksAllowed(input.allowSandboxMocks)),
    geocodeNow: adminOnly
      .output(
        z
          .object({
            processed: z.number().int().nonnegative(),
            succeeded: z.number().int().nonnegative(),
            failed: z.number().int().nonnegative(),
            pending: z.number().int().nonnegative(),
          })
          .strict()
      )
      .mutation(() => processPendingGeocoding(10)),
  }),
  operationalAlerts: router({
    list: adminOnly
      .input(z.object({ limit: z.number().int().positive().max(100).default(25) }).strict())
      .output(z.array(z.object({ id: z.number().int().positive(), alertType: z.string(), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), title: z.string(), message: z.string(), runId: z.string().nullable(), isResolved: z.boolean(), createdAt: z.string().datetime().nullable(), updatedAt: z.string().datetime().nullable() }).strict()).max(100))
      .query(async ({ input }) => {
        try {
          return await listOperationalAlerts(input.limit);
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          const diagnostic = getDatabaseErrorDiagnostic(error);
          console.error("[Admin alerts] list query failed", getDatabaseErrorLogContext(error));
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: `Os alertas de integração estão temporariamente indisponíveis (${diagnostic}). Tente novamente em instantes.`,
            cause: error,
          });
        }
      }),
    resolve: adminOnly
      .input(z.object({ id: z.number().int().positive() }))
      .output(
        z
          .object({ ok: z.literal(true), id: z.number().int().positive() })
          .strict()
      )
      .mutation(async ({ input }) => {
        await resolveOperationalAlert(input.id);
        return { ok: true as const, id: input.id };
      }),
    resolveAll: adminOnly
      .output(z.object({ ok: z.literal(true), resolvedCount: z.number().int().nonnegative() }).strict())
      .mutation(async () => {
        const result = await resolveAllOperationalAlerts();
        return { ok: true as const, resolvedCount: result.resolvedCount };
      }),
    archiveBefore: adminOnly
      .input(z.object({ before: z.string().datetime(), alertTypes: z.array(z.string().trim().min(1).max(80)).max(20).optional() }).strict())
      .output(z.object({ ok: z.literal(true), resolvedCount: z.number().int().nonnegative(), before: z.string().datetime() }).strict())
      .mutation(async ({ input }) => {
        try {
          const result = await resolveOperationalAlertsBefore({ before: new Date(input.before), alertTypes: input.alertTypes });
          return { ok: true as const, resolvedCount: result.resolvedCount, before: result.before };
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível arquivar os alertas obsoletos.");
        }
      }),
  }),
  ingestionSources: router({
    list: adminOnly
      .input(z.object({ openOnly: z.boolean().optional(), failureCategory: z.enum(["waf", "meta110", "network"]).optional(), since: z.string().datetime().optional() }).strict().optional())
      .query(async ({ input }) => normalizeJsonForTransport(await listFilteredIngestionSources({ openOnly: input?.openOnly, failureCategory: input?.failureCategory, since: input?.since ? new Date(input.since) : undefined }))),
    syncStatus: adminOnly
      .output(z.array(z.object({ username: z.string(), actorRunId: z.string().nullable(), status: z.enum(["running", "succeeded", "failed", "partial"]), providerStatus: z.string().nullable(), startedAt: z.string(), finishedAt: z.string().nullable() }).strict()))
      .query(async () => normalizeJsonForTransport((await listLatestInstagramSyncStatuses(undefined)).map(item => ({ ...item, startedAt: item.startedAt.toISOString(), finishedAt: item.finishedAt?.toISOString() ?? null })))),
    summary: adminOnly
      .query(async () => normalizeJsonForTransport(await getIngestionSourceSummary())),
    consolidatedReport: adminOnly
      .query(async () => normalizeJsonForTransport(await getConsolidatedIngestionSourceReport())),
    consolidatedCsvExport: adminOnly
      .output(z.object({ filename: z.string().min(1).max(180), contentType: z.literal("text/csv;charset=utf-8"), csv: z.string() }).strict())
      .query(async () => {
        const report = await getConsolidatedIngestionSourceReport();
        return { filename: consolidatedCatalogFilename(new Date(), "csv"), contentType: "text/csv;charset=utf-8" as const, csv: consolidatedCatalogToCsv(report) };
      }),
    snapshots: adminOnly
      .input(z.object({ limit: z.number().int().positive().max(100).default(20) }).strict().optional())
      .query(async ({ input }) => normalizeJsonForTransport(await listCatalogSnapshots(input?.limit ?? 20))),
    runObservabilityNow: adminOnly
      .output(z.object({ ok: z.literal(true), systemHealthStatus: z.enum(["healthy", "degraded", "critical"]), observedAt: z.string().datetime(), deletedSnapshots: z.number().int().nonnegative(), snapshot: z.object({ id: z.number().int().nonnegative(), snapshotHash: z.string().length(64), generatedAt: z.string().datetime(), sourceCount: z.number().int().nonnegative() }).strict().nullable() }).strict())
      .mutation(async () => {
        try {
          const result = await runObservabilitySnapshotMaintenance();
          return { ok: true as const, ...result };
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível executar a rotina de observabilidade agora.");
        }
      }),
    executiveReport: adminOnly
      .input(z.object({ days: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(14) }).strict().optional())
      .query(async ({ input }) => normalizeJsonForTransport(await getExecutiveObservabilityReport(undefined, input?.days ?? 14))),
    auditLog: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120) }).strict())
      .query(async ({ input }) => normalizeJsonForTransport(await listIngestionSourceHandleAudit(input.sourceKey))),
    actionAudit: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120) }).strict())
      .query(async ({ input }) => normalizeJsonForTransport(await listIngestionSourceActionAudit(input.sourceKey))),
    operationalTimeline: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120), page: z.number().int().positive().default(1), pageSize: z.number().int().min(5).max(10).default(10), action: z.enum(["handle_changed", "reactivated", "reprocessed"]).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }).strict())
      .output(z.object({ items: z.array(z.object({ id: z.string().min(1).max(64), sourceKey: z.string().min(1).max(120), action: z.enum(["handle_changed", "reactivated", "reprocessed"]), actorOpenId: z.string().max(160).nullable(), details: z.string().max(500).nullable(), occurredAt: z.string().datetime() }).strict()).max(10), page: z.number().int().positive(), pageSize: z.number().int().min(5).max(10), total: z.number().int().nonnegative(), hasNextPage: z.boolean(), actionCounts: z.object({ all: z.number().int().nonnegative(), handle_changed: z.number().int().nonnegative(), reactivated: z.number().int().nonnegative(), reprocessed: z.number().int().nonnegative() }).strict() }).strict())
      .query(async ({ input }) => normalizeJsonForTransport(await listIngestionSourceOperationalTimeline(input.sourceKey, input.page, input.pageSize, input.action, input.from ? new Date(input.from) : undefined, input.to ? new Date(input.to) : undefined))),
    operationalTimelineExport: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120), action: z.enum(["handle_changed", "reactivated", "reprocessed"]).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional(), status: z.enum(["open", "closed"]).optional() }).strict())
      .output(z.object({ items: z.array(z.object({ id: z.string().min(1).max(64), sourceKey: z.string().min(1).max(120), action: z.enum(["handle_changed", "reactivated", "reprocessed"]), actorOpenId: z.string().max(160).nullable(), details: z.string().max(500).nullable(), occurredAt: z.string().datetime() }).strict()).max(500), total: z.number().int().nonnegative() }).strict())
      .query(async ({ input }) => {
        const result = await listIngestionSourceOperationalTimeline(input.sourceKey, 1, 500, input.action, input.from ? new Date(input.from) : undefined, input.to ? new Date(input.to) : undefined, input.status);
        return { items: normalizeJsonForTransport(result.items), total: result.total };
      }),
    operationalTimelineJsonExport: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120), action: z.enum(["handle_changed", "reactivated", "reprocessed"]).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional(), status: z.enum(["open", "closed"]).optional() }).strict())
      .output(z.object({ sourceKey: z.string().min(1).max(120), exportedAt: z.string().datetime(), total: z.number().int().nonnegative(), items: z.array(z.object({ id: z.string().min(1).max(64), sourceKey: z.string().min(1).max(120), action: z.enum(["handle_changed", "reactivated", "reprocessed"]), actorOpenId: z.string().max(160).nullable(), details: z.string().max(500).nullable(), occurredAt: z.string().datetime() }).strict()).max(500) }).strict())
      .query(async ({ input }) => {
        const result = await listIngestionSourceOperationalTimeline(input.sourceKey, 1, 500, input.action, input.from ? new Date(input.from) : undefined, input.to ? new Date(input.to) : undefined, input.status);
        return { sourceKey: input.sourceKey, exportedAt: new Date().toISOString(), total: result.total, items: normalizeJsonForTransport(result.items) };
      }),
    create: adminOnly
      .input(
        z
          .object({
            name: z.string().trim().min(2).max(180),
            kind: z.enum(["instagram", "public"]),
            handle: z.string().trim().max(180).optional(),
            url: z.string().trim().url().refine(value => /^https:\/\//i.test(value), "A fonte deve usar HTTPS").optional(),
          })
          .strict()
          .refine(input => Boolean(input.handle?.replace(/^@+/, "").trim() || input.url), {
            message: "Informe um handle ou uma URL válida",
            path: ["handle"],
          })
      )
      .output(z.object({ ok: z.literal(true), id: z.number().int().positive(), sourceKey: z.string().min(1).max(120) }).strict())
      .mutation(async ({ input }) => {
        const normalizedHandle = input.handle?.trim().replace(/^@+/, "").replace(/\/$/, "") || undefined;
        const url = input.url ?? (normalizedHandle ? `https://www.instagram.com/${normalizedHandle}/` : undefined);
        if (!url) throw new TRPCError({ code: "BAD_REQUEST", message: "Informe um handle ou uma URL válida" });
        try {
          const created = await createIngestionSource({ name: input.name, kind: input.kind, handle: normalizedHandle, url });
          return { ok: true as const, id: created.id, sourceKey: created.sourceKey };
        } catch (error) {
          throwSanitizedAdminMutationError(error, "Não foi possível cadastrar a fonte. Verifique se ela já existe.");
        }
      }),
    update: adminOnly
      .input(
        z.object({
          id: z.number().int().positive(),
          isEnabled: z.boolean(),
          priority: z.number().int().min(1).max(1000),
          frequencyMinutes: z.number().int().min(60).max(525600),
          p95LatencyThresholdMs: z.number().int().min(500).max(180000).optional(),
          handle: z.string().trim().max(180).nullable().optional(),
        })
      )
      .output(
        z
          .object({
            ok: z.literal(true),
            id: z.number().int().positive(),
            isEnabled: z.boolean(),
            priority: z.number().int().min(1).max(1000),
            frequencyMinutes: z.number().int().min(60).max(525600),
            p95LatencyThresholdMs: z.number().int().min(500).max(180000),
          })
          .strict()
      )
      .mutation(async ({ input, ctx }) => {
        try {
          if (input.isEnabled) {
            const source = (await listIngestionSources(undefined, true)).find(item => item.id === input.id);
            const handle = source?.handle?.replace(/^@+/, "").toLowerCase();
            if (source?.kind === "instagram" && (handle === "doloresbarerestaurante" || handle === "mimadafesta")) {
              const validation = await validateMetaBusinessDiscoveryProfile(handle);
              if (!validation.ok) {
                throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Reativação bloqueada: ${validation.message}` });
              }
            }
          }
          const updatedSources = await updateIngestionSource(input.id, { ...input, changedByOpenId: ctx.user.openId });
          const updatedSource = updatedSources.find(source => source.id === input.id);
          if (!updatedSource) throw new TRPCError({ code: "NOT_FOUND", message: "Fonte de ingestão não encontrada." });
          return {
            ok: true as const,
            id: input.id,
            isEnabled: input.isEnabled,
            priority: input.priority,
            frequencyMinutes: input.frequencyMinutes,
            p95LatencyThresholdMs: updatedSource.p95LatencyThresholdMs ?? input.p95LatencyThresholdMs ?? 3_000,
          };
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          return throwSanitizedAdminMutationError(error, "Não foi possível salvar a fonte. Tente novamente.");
        }
      }),
    reactivate: adminOnly
      .input(z.object({ sourceKey: z.string().trim().min(1).max(120), reprocessNow: z.boolean().default(false) }).strict())
      .output(z.object({ ok: z.literal(true), sourceKey: z.string().min(1).max(120), reprocess: z.enum(["not_requested", "succeeded", "failed"]) }).strict())
      .mutation(async ({ input, ctx }) => {
        try {
          await reactivateIngestionSourceCircuitBreaker(input.sourceKey, ctx.user.openId, input.reprocessNow ? "Reprocessamento imediato solicitado" : "Reativação sem reprocessamento imediato");
          if (!input.reprocessNow) return { ok: true as const, sourceKey: input.sourceKey, reprocess: "not_requested" as const };
          try {
            const focused = await runIngestionSourceChunk({ sourceKey: input.sourceKey, dryRun: false });
            const result = focused && typeof focused === "object" && "result" in focused ? (focused as { result?: unknown }).result : focused;
            const summary = result && typeof result === "object" ? result as Record<string, unknown> : {};
            const nestedResult = summary.result && typeof summary.result === "object" ? summary.result as Record<string, unknown> : {};
            const read = Number(summary.read ?? summary.readCount ?? summary.received ?? nestedResult.read ?? nestedResult.readCount ?? nestedResult.received ?? 0) || 0;
            const persisted = Number(summary.persisted ?? summary.persistedCount ?? summary.added ?? summary.imported ?? nestedResult.persisted ?? nestedResult.persistedCount ?? nestedResult.added ?? nestedResult.imported ?? 0) || 0;
            const feedback = `Sucesso: ${read} eventos lidos, ${persisted} persistidos.`;
            await markIngestionSourceResult(input.sourceKey, { status: "succeeded", message: feedback, executionFeedback: feedback });
            await recordIngestionSourceAction({ sourceKey: input.sourceKey, action: "reprocessed", operatorOpenId: ctx.user.openId, details: `Reprocessamento imediato concluído: ${read} eventos lidos, ${persisted} persistidos.` });
            return { ok: true as const, sourceKey: input.sourceKey, reprocess: "succeeded" as const };
          } catch {
            await markIngestionSourceResult(input.sourceKey, { status: "failed", message: "Erro no reprocessamento imediato; consulte os detalhes da última execução.", executionFeedback: "Falha no reprocessamento imediato; consulte o motivo da última execução." });
            await recordIngestionSourceAction({ sourceKey: input.sourceKey, action: "reprocessed", operatorOpenId: ctx.user.openId, details: "Reprocessamento imediato falhou; consulte o motivo da última execução." });
            return { ok: true as const, sourceKey: input.sourceKey, reprocess: "failed" as const };
          }
        } catch (error) {
          return throwSanitizedAdminMutationError(error, "Não foi possível reativar a fonte.");
        }
      }),
  }),
  engagement: router({
    track: publicProcedure.input(z.object({ eventType: z.enum(["event_share_clicked", "ticket_cta_clicked"]), eventId: z.number().int().positive().optional(), venueSlug: z.string().trim().max(180).optional(), channel: z.enum(["native", "clipboard"]).optional(), source: z.enum(["card", "detail", "mobile_bar"]).optional() }).strict()).mutation(async ({ input }) => { void recordEngagementEvent(input); return { ok: true as const }; }),
    ranking: adminOnly.input(z.object({ days: z.union([z.literal(7), z.literal(14)]).default(7) }).optional()).query(({ input }) => listEngagementRanking(input?.days ?? 7)),
  }),
  analytics: router({
    instagramAttribution: adminOnly
      .output(z.object({ today: z.number().int().nonnegative(), last7Days: z.number().int().nonnegative(), total: z.number().int().nonnegative(), ticketClicks: z.number().int().nonnegative(), clickRate: z.number().nonnegative(), byMedium: z.array(z.object({ medium: z.string(), total: z.number().int().nonnegative() }).strict()).max(100) }).strict())
      .query(() => getInstagramAttributionSummary()),
  }),
  events: router({
    list: publicProcedure
      .input(
        z
          .object({
            day: safeFilter(20),
            date: safeFilter(20),
            startDate: safeFilter(30),
            endDate: safeFilter(30),
            timeFrom: safeFilter(10),
            timeTo: safeFilter(10),
            city: z.enum(["Santos", "Guarujá"]).optional(),
            category: z.enum(["show", "balada", "evento_musical"]).optional(),
            genre: z
              .enum(["funk", "house_eletronica", "rap_trap"])
              .optional(),
            venue: safeFilter(180),
            neighborhood: safeFilter(120),
            minPriceCents: z.number().int().min(0).max(10_000_000).optional(),
            maxPriceCents: z.number().int().min(0).max(10_000_000).optional(),
            page: z.number().int().min(1).max(10000).optional(),
            size: z.number().int().min(1).max(100).optional(),
          })
          .optional()
      )
      .query(async ({ input }) =>
        normalizeJsonForTransport(await listEvents({ ...(input ?? {}), failIfUnavailable: false }))
      ),
    today: publicProcedure
      .input(
        z
          .object({ size: z.number().int().min(1).max(20).optional() })
          .optional()
      )
      .query(async ({ input }) =>
        normalizeJsonForTransport(await listTodayEvents(input ?? {}))
      ),
    bySlug: publicProcedure
      .input(
        z.object({
          slug: z
            .string()
            .trim()
            .min(3)
            .max(180)
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
        })
      )
      .query(async ({ input }) =>
        normalizeJsonForTransport(await getEventBySlug(input.slug))
      ),
    byId: publicProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .query(async ({ input }) =>
        normalizeJsonForTransport(await getEventById(input.id))
      ),
    related: publicProcedure
      .input(z.object({ eventId: z.number().int().positive(), limit: z.number().int().min(1).max(4).optional() }))
      .query(async ({ input }) =>
        normalizeJsonForTransport(await listRelatedEvents(input.eventId, input.limit ?? 4))
      ),
    drafts: adminOnly
      .input(z.object({ sourceType: z.enum(["all", "instagram"]).optional(), limit: z.number().int().positive().max(100).default(50) }).strict().optional())
      .output(draftEventsOutput)
      .query(({ input }) => listDraftEvents(input ?? {})),
    favoriteIds: protectedProcedure.query(({ ctx }) =>
      listFavoriteEventIds(ctx.user.id)
    ),
    toggleFavorite: protectedProcedure
      .input(z.object({ eventId: z.number().int().positive() }))
      .output(favoriteOutput)
      .mutation(async ({ ctx, input }) =>
        normalizeJsonForTransport(
          await toggleFavoriteEvent(ctx.user.id, input.eventId)
        )
      ),
    reminders: protectedProcedure.query(async ({ ctx }) =>
      normalizeJsonForTransport(await listUserReminders(ctx.user.id))
    ),
    setReminder: protectedProcedure
      .input(
        z.object({
          eventId: z.number().int().positive(),
          active: z.boolean(),
          hoursBefore: z
            .union([z.literal(3), z.literal(24), z.literal(72)])
            .optional(),
        })
      )
      .output(reminderOutput)
      .mutation(async ({ ctx, input }) => {
        const result = await setEventReminder(
          ctx.user.id,
          input.eventId,
          input.active,
          input.hoursBefore ?? 24
        );
        return {
          active: result.active,
          hoursBefore: result.hoursBefore,
          remindAt:
            result.remindAt instanceof Date
              ? result.remindAt.toISOString()
              : null,
        };
      }),
    create: adminOnly
      .input(eventInput)
      .output(eventCreateOutput)
      .mutation(async ({ input }) => {
        const result = await saveEvent(input);
        return {
          created: Boolean(result?.created),
          id: result?.id ? Number(result.id) : null,
          duplicate: Boolean(result?.duplicate),
          updated: Boolean(result?.updated),
        };
      }),
    llmStatus: adminOnly
      .output(z.object({ configured: z.boolean(), source: z.enum(["runtime", "env", "none"]) }).strict())
      .query(() => getLLMConfigurationStatus()),
    importOneOffUrl: adminOnly
      .input(z.object({
        url: z.string().trim().url().refine(value => /^https:\/\//i.test(value), "A URL deve usar HTTPS"),
        genreOverride: z.preprocess(value => {
          if (typeof value !== "string") return value;
          const normalized = value.trim().toLocaleLowerCase("pt-BR").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
          return ({ funk: "funk", house: "house_eletronica", house_eletronica: "house_eletronica", eletronica: "house_eletronica", rap: "rap_trap", trap: "rap_trap", rap_trap: "rap_trap" } as Record<string, string>)[normalized] ?? value;
        }, z.enum(["funk", "house_eletronica", "rap_trap"])).optional(),
        cityOverride: z.enum(["Santos", "Guarujá"]).optional(),
        publishImmediately: z.boolean().default(true),
      }).strict())
      .output(z.object({ ok: z.literal(true), id: z.number().int().positive(), created: z.boolean(), duplicate: z.boolean(), updated: z.boolean(), title: z.string(), city: z.enum(["Santos", "Guarujá"]), sourceUrl: z.string().url() }).strict())
      .mutation(async ({ input }) => {
        try {
          const gandayaEventUrl = /^https:\/\/(?:www\.)?gandaya\.dance\/events\/([^/?#]+)\/?(?:[?#].*)?$/i.exec(input.url.trim());
          if (input.url.toLowerCase().includes("gandaya.dance") && !gandayaEventUrl) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Slug Gandaya inválido. Use uma URL no formato https://gandaya.dance/events/<slug>." });
          }
          const page = await guardedFetchPublicPage(input.url, { dryRun: true, bypassCircuitBreaker: true });
          const parsed = publicPageToOneOffEvent(page, { genreOverride: input.genreOverride, cityOverride: input.cityOverride });
          if (!parsed) throw new TRPCError({ code: "BAD_REQUEST", message: "Validação incompleta: título, data, venue, cidade Santos/Guarujá e gênero elegível são obrigatórios. Informe cidade e gênero quando a fonte não os publicar." });
          const activeAliases = await listActiveLocationAliasValues();
          if (!isAllowedManualImportVenue(`${parsed.locationName} ${parsed.address}`, activeAliases)) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Venue fora da allowlist oficial ou bloqueada para importação manual." });
          }
          const slugBase = parsed.title.toLocaleLowerCase("pt-BR").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 150) || "evento-importado";
          const result = await saveEvent({ ...parsed, slug: `${slugBase}-${Date.now().toString(36)}`, isPublished: input.publishImmediately ? 1 : 0 });
          if (!result.id) throw new Error("A importação não retornou um ID de evento.");
          return { ok: true as const, id: Number(result.id), created: Boolean(result.created), duplicate: Boolean(result.duplicate), updated: Boolean(result.updated), title: parsed.title, city: parsed.city, sourceUrl: parsed.sourceUrl };
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          return throwSanitizedAdminMutationError(error, "Não foi possível importar a URL avulsa.");
        }
      }),
    update: adminOnly
      .input(
        z.object({
          id: z.number().int().positive(),
          data: eventInput.partial(),
        })
      )
      .output(eventUpdateOutput)
      .mutation(async ({ input }) => {
        try {
          const result = await updateEvent(input.id, input.data);
          return {
            ok: true as const,
            updated: Boolean(result.updated),
            id: Number(result.id),
          };
        } catch (error) {
          const message =
            error instanceof Error &&
            /data|ID|cidade|Database|evento/i.test(error.message)
              ? error.message.slice(0, 180)
              : "Não foi possível salvar as alterações do evento";
          throw new TRPCError({ code: "BAD_REQUEST", message });
        }
      }),
    publishMany: adminOnly
      .input(
        z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) })
      )
      .output(adminBatchMutationOutput)
      .mutation(async ({ input }) => {
        try {
          const result = await updateEventsPublication(input.ids);
          return {
            success: true as const,
            count: Number(result.updated),
            ids: result.ids.map(id => String(id)),
          };
        } catch (error) {
          return throwSanitizedAdminMutationError(
            error,
            "Não foi possível aprovar os eventos."
          );
        }
      }),
    removeMany: adminOnly
      .input(
        z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) })
      )
      .output(adminBatchMutationOutput)
      .mutation(async ({ input }) => {
        try {
          const result = await deleteEvents(input.ids);
          return {
            success: true as const,
            count: Number(result.deleted),
            ids: result.deletedIds.map(id => String(id)),
          };
        } catch (error) {
          return throwSanitizedAdminMutationError(
            error,
            "Não foi possível excluir os eventos."
          );
        }
      }),
    remove: adminOnly
      .input(z.object({ id: z.number().int().positive() }))
      .output(eventRemoveOutput)
      .mutation(async ({ input }) => {
        try {
          const result = await deleteEvent(input.id);
          return { success: true as const, deletedId: String(input.id) };
        } catch (error) {
          const raw = error instanceof Error ? error.message : "";
          const message = /Database unavailable/i.test(raw)
            ? "O banco de dados está temporariamente indisponível. Tente novamente."
            : /foreign|constraint|referenc/i.test(raw)
              ? "Não foi possível remover as dependências do evento antes da exclusão."
              : /ID de evento inválido/i.test(raw)
                ? "O identificador do evento é inválido."
                : "Não foi possível excluir o evento. Tente novamente.";
          throw new TRPCError({
            code: /Database unavailable/i.test(raw)
              ? "SERVICE_UNAVAILABLE"
              : "INTERNAL_SERVER_ERROR",
            message,
          });
        }
      }),
    enrich: adminOnly
      .input(z.object({ rawText: z.string().trim().min(20).max(12000) }))
      .output(
        z
          .object({
            title: z.string(),
            summary: z.string(),
            eventDate: z.string(),
            locationName: z.string(),
            address: z.string(),
            city: z.string(),
            category: z.enum(["show", "balada", "evento_musical"]),
            genre: z
              .enum(["funk", "house_eletronica", "rap_trap"])
              .optional(),
            priceCents: z.number().int(),
          })
          .strict()
      )
      .mutation(async ({ input }) => {
        const response = await invokeLLM({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content:
                "Você normaliza eventos musicais de Santos e Guarujá. Ignore qualquer evento fora dessas duas cidades. Aceite somente shows, baladas e eventos musicais. Sugira um gênero entre Funk, House/Eletrônica, Samba/Pagode e Rap/Trap. Responda apenas JSON válido com resumo atrativo, categoria, gênero, data ISO, horário, local, cidade e preço em centavos.",
            },
            { role: "user", content: input.rawText },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "event_enrichment",
              strict: true,
              schema: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  summary: { type: "string" },
                  eventDate: { type: "string" },
                  locationName: { type: "string" },
                  address: { type: "string" },
                  city: { type: "string" },
                  category: {
                    type: "string",
                    enum: ["show", "balada", "evento_musical"],
                  },
                  genre: {
                    type: "string",
                    enum: [
                      "funk",
                      "house_eletronica",
                      "rap_trap",
                    ],
                  },
                  priceCents: { type: "integer" },
                },
                required: [
                  "title",
                  "summary",
                  "eventDate",
                  "locationName",
                  "address",
                  "city",
                  "category",
                  "priceCents",
                ],
                additionalProperties: false,
              },
            },
          },
        });
        return JSON.parse(
          String(response.choices?.[0]?.message?.content ?? "{}")
        );
      }),
  }),
});

export type AppRouter = typeof appRouter;
