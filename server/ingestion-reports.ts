import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { extractOcrText, isGracefullyDegradedMetaFailure } from "./instagram-pipeline";
import {
  ingestionRuns,
  ingestionStoryAuditLogs,
  operationalAlerts,
  ingestionSources,
  events,
  monitoredBrands,
} from "../drizzle/schema";
import {
  classifyCriticalMetaReason,
  sendCriticalMetaAlert,
} from "./meta-alert-webhook";
import { getDatabaseErrorLogContext, getDb, recordIngestionSourceReportSummary, recordOperationalAlert, toPostgresDateParameter, toSafeIsoDate } from "./db";
import { buildIngestionSourceReportSummaries } from "./ingestion-source-report";
import { registerBackgroundTask } from "./background-tasks";
import {
  buildFreshnessCriticalAlert,
  buildReconciliationDivergenceAlert,
  buildStructuredPersistenceMismatchAlert,
} from "./operational-alert-rules";
import {
  InstagramIntegrationFailure,
  getMetaFailureStatus,
} from "./instagram-pipeline";
import { listHeartbeatJobs } from "./_core/heartbeat";
import { shouldUseSandboxMocks } from "./ingestion-preview-settings";
import { isWafBlockedFailure } from "./ingestion";
import { serializeIngestionCounts, serializeIngestionDetails, serializeRoutineDetails, parseJsonObjectColumn } from "./json-contracts";
import { reconcileIngestionResult } from "./reconciliation";
import type { RunStatus } from "../shared/domain";
const normalizeBrandMatch = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");

const BRAND_PLATFORM_BY_SOURCE_TYPE: Record<string, string> = {
  articket: "ArTicket", blackpass: "Black Pass", blacktag: "Blacktag", gandaya: "Gandaya",
  ingresse: "Ingresse", mringressos: "Mr Ingressos", source: "Bilheterias itinerantes",
  sympla: "Sympla", ticket360: "Ticket360", weticket: "WeTicket", zig: "Zig",
  manual: "Importação manual", manualentry: "Importação manual", manualimport: "Importação manual",
  manualreview: "Importação manual", adminmanual: "Importação manual",
};

function platformForBrandEvent(sourceType: string | null) {
  if (!sourceType) return null;
  const normalized = normalizeBrandMatch(sourceType);
  if (normalized.startsWith("instagram")) return "Instagram";
  const sourceKey = normalized.startsWith("public") ? normalized.slice("public".length) : normalized;
  return BRAND_PLATFORM_BY_SOURCE_TYPE[sourceKey] ?? null;
}

type MonitoredBrandConfig = { id: number; name: string; slug: string; platforms: string[]; cities: string[]; matchTerms: string[]; isActive: number };
type MonitoredBrandEventRow = { title: string; slug?: string | null; description?: string | null; sourceUrl: string | null; locationName?: string | null; organizer?: string | null; city: string | null; eventDate: Date; sourceType: string | null; isPublished?: number; isArchived?: number; createdAt: Date; updatedAt: Date };

// Runtime-only compatibility defaults. They affect reporting/matching, never write to Neon.
const BRAND_REPORT_OVERRIDES: Record<string, { platforms?: string[]; matchTerms?: string[] }> = {
  "mimada-festa": { platforms: ["Gandaya"], matchTerms: ["Mimada Casa 412", "MimadaCasa412"] },
};

const normalizeBrandWords = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");

function hasBrandPhrase(text: string, term: string) {
  const normalizedText = normalizeBrandWords(text);
  const normalizedTerm = normalizeBrandWords(term);
  return normalizedTerm.length >= 3 && (` ${normalizedText} `).includes(` ${normalizedTerm} `);
}

function sourceUrlPath(sourceUrl: string | null) {
  if (!sourceUrl) return "";
  try { return new URL(sourceUrl).pathname; }
  catch { return sourceUrl.split(/[?#]/, 1)[0] ?? ""; }
}

function brandTerms(brand: MonitoredBrandConfig) {
  return Array.from(new Set([brand.name, ...brand.matchTerms]));
}

function matchBrandsForEvent(brands: MonitoredBrandConfig[], row: MonitoredBrandEventRow) {
  const highConfidenceFields = [row.title, row.slug ?? "", sourceUrlPath(row.sourceUrl), row.organizer ?? "", row.locationName ?? ""];
  const strongMatches = brands.filter(brand => brandTerms(brand).some(term => highConfidenceFields.some(field => hasBrandPhrase(field, term))));
  if (strongMatches.length > 0) return strongMatches;

  // Descriptions are noisy; only compound aliases are eligible as weak fallback evidence.
  const weakMatches = brands.map(brand => {
    const specificity = Math.max(0, ...brandTerms(brand)
      .filter(term => normalizeBrandWords(term).includes(" ") && hasBrandPhrase(row.description ?? "", term))
      .map(term => normalizeBrandWords(term).replace(/ /g, "").length));
    return { brand, specificity };
  }).filter(match => match.specificity > 0);
  if (weakMatches.length === 0) return [];
  const bestSpecificity = Math.max(...weakMatches.map(match => match.specificity));
  const bestMatches = weakMatches.filter(match => match.specificity === bestSpecificity);
  return bestMatches.length === 1 ? [bestMatches[0]!.brand] : [];
}

export function aggregateBrandMonitoringMetrics(brands: MonitoredBrandConfig[], rows: MonitoredBrandEventRow[], now = new Date()) {
  const effectiveBrands = brands.map(brand => {
    const override = BRAND_REPORT_OVERRIDES[brand.slug];
    return {
      ...brand,
      platforms: Array.from(new Set([...brand.platforms, ...(override?.platforms ?? [])])),
      matchTerms: Array.from(new Set([...brand.matchTerms, ...(override?.matchTerms ?? [])])),
    };
  });
  const metrics = new Map(effectiveBrands.map(brand => [brand.slug, { editionsDetected: 0, rescrapes: 0, latestEditionDate: null as string | null, lastDetectedAt: null as string | null, platforms: [...brand.platforms] }]));
  for (const row of rows) {
    const eventPlatform = platformForBrandEvent(row.sourceType);
    const eventDate = new Date(row.eventDate);
    if (!eventPlatform || !Number.isFinite(eventDate.getTime()) || eventDate < now || row.isPublished === 0 || row.isArchived === 1) continue;
    const cityBrands = effectiveBrands.filter(brand => brand.cities.some(city => normalizeBrandMatch(city) === normalizeBrandMatch(row.city ?? "")));
    for (const match of matchBrandsForEvent(cityBrands, row)) {
      const current = metrics.get(match.slug)!;
      current.editionsDetected += 1;
      if (!current.platforms.some(platform => normalizeBrandMatch(platform) === normalizeBrandMatch(eventPlatform))) current.platforms.push(eventPlatform);
      const createdAt = new Date(row.createdAt).getTime();
      const updatedAt = new Date(row.updatedAt).getTime();
      if (updatedAt - createdAt > 60_000) current.rescrapes += 1;
      const editionDate = eventDate.toISOString();
      if (!current.latestEditionDate || editionDate > current.latestEditionDate) current.latestEditionDate = editionDate;
      const detectedAt = new Date(row.updatedAt).toISOString();
      if (!current.lastDetectedAt || detectedAt > current.lastDetectedAt) current.lastDetectedAt = detectedAt;
    }
  }
  return effectiveBrands.map(brand => ({
    id: brand.id,
    name: brand.name,
    slug: brand.slug,
    cities: brand.cities,
    matchTerms: brand.matchTerms,
    isActive: brand.isActive === 1,
    ...metrics.get(brand.slug)!,
  }));
}

export async function getBrandMonitoringMetrics() {
  const db = await getDb();
  if (!db) return [];
  const brands = await db.select().from(monitoredBrands).where(eq(monitoredBrands.isActive, 1)).orderBy(asc(monitoredBrands.name));
  if (brands.length === 0) return [];
  const now = new Date();
  const rows = await db.select({ id: events.id, title: events.title, slug: events.slug, description: events.description, sourceUrl: events.sourceUrl, locationName: events.locationName, city: events.city, eventDate: events.eventDate, sourceType: events.sourceType, isPublished: events.isPublished, isArchived: events.isArchived, createdAt: events.createdAt, updatedAt: events.updatedAt })
    .from(events)
    .where(and(eq(events.isPublished, 1), eq(events.isArchived, 0), gte(events.eventDate, now)));
  return aggregateBrandMonitoringMetrics(brands, rows, now);
}

export function isCriticalIngestionFailure(details: unknown) {
  const text =
    typeof details === "string" ? details : JSON.stringify(details ?? "");
  if (/(?:bloqueado por waf|cloudflare|akamai|anti.?bot|challenge|access denied)/i.test(text)) return false;
  return /timeout|http\s*5\d{2}|status\s*5\d{2}|\b5\d{2}\b|http\s*200[^\n]*(zero|0)[^\n]*(mídia|media)/i.test(
    text
  );
}

function parseDetails(details: unknown): unknown {
  if (typeof details !== "string") return details;
  try {
    return JSON.parse(details);
  } catch {
    return details;
  }
}

function isSandboxRestrictedDetails(details: unknown) {
  const text = typeof details === "string" ? details : JSON.stringify(details ?? "");
  return /sandbox_restricted|previewmock/i.test(text);
}

function safeReportError(value: unknown) {
  return String(value ?? "Falha não especificada")
    .replace(/https?:\/\/[^\s]+/gi, "fonte pública")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export { toSafeIsoDate } from "./db";

type ReportStageResult<T> = { value: T; diagnostic: string | null };

/**
 * A report is an aggregate of several independent read-only projections. A
 * secondary projection must not turn the whole report into SERVICE_UNAVAILABLE.
 * Keep the stage name short and never return database/stack details to clients.
 */
export async function runReportStage<T>(
  stage: string,
  fallback: T,
  operation: () => Promise<T>,
): Promise<ReportStageResult<T>> {
  try {
    return { value: await operation(), diagnostic: null };
  } catch (error) {
    const message = safeReportError(error);
    console.error("[Admin reports] stage failed", {
      stage,
      ...getDatabaseErrorLogContext(error),
      message,
    });
    return { value: fallback, diagnostic: `stage:${stage}` };
  }
}

function buildAutomationStatusSnapshot(
  runs: Array<{
    id: number;
    routine: string;
    sourceKey: string | null;
    status: string;
    startedAt: Date;
    finishedAt: Date | null;
    details: unknown;
  }>
) {
  const latest = [...runs].sort(
    (a, b) =>
      new Date(b.finishedAt ?? b.startedAt).getTime() -
      new Date(a.finishedAt ?? a.startedAt).getTime()
  )[0];
  if (!latest)
    return {
      lastExecutionAt: null,
      routine: null,
      runId: null,
      status: "never",
      sources: [],
      errors: [],
    };
  const details = parseDetails(latest.details);
  const root =
    details && typeof details === "object"
      ? (details as Record<string, unknown>)
      : {};
  const summary =
    root.automationSummary && typeof root.automationSummary === "object"
      ? (root.automationSummary as Record<string, unknown>)
      : root;
  const rawSources = Array.isArray(summary.sources)
    ? summary.sources
    : [
        {
          sourceKey: latest.sourceKey ?? latest.routine,
          read: root.read,
          added: root.added ?? root.persisted ?? root.imported,
          updated: root.updated,
          ignored: root.ignored ?? root.filtered,
          errors: root.errors,
        },
      ];
  const sources = rawSources
    .filter(item => item && typeof item === "object")
    .slice(0, 20)
    .map(item => {
      const source = item as Record<string, unknown>;
      const errors = Array.isArray(source.errors)
        ? source.errors
            .slice(0, 10)
            .map(error => ({
              status:
                error && typeof error === "object"
                  ? Number((error as Record<string, unknown>).status ?? 0) ||
                    null
                  : null,
              message: safeReportError(
                error && typeof error === "object"
                  ? (error as Record<string, unknown>).message
                  : error
              ),
            }))
        : [];
      return {
        sourceKey: String(
          source.sourceKey ?? latest.sourceKey ?? latest.routine
        ),
        read: Number(source.read ?? 0) || 0,
        added: Number(source.added ?? 0) || 0,
        updated: Number(source.updated ?? 0) || 0,
        ignored: Number(source.ignored ?? 0) || 0,
        errors,
      };
    });
  const errors = Array.isArray(summary.errors)
    ? summary.errors.slice(0, 20).map(error => {
        const item =
          error && typeof error === "object"
            ? (error as Record<string, unknown>)
            : {};
        return {
          sourceKey: String(
            item.sourceKey ?? latest.sourceKey ?? latest.routine
          ),
          status: Number(item.status ?? 0) || null,
          message: safeReportError(item.message),
        };
      })
    : sources.flatMap(source =>
        source.errors.map(error => ({ sourceKey: source.sourceKey, ...error }))
      );
  const status = ["succeeded", "partial", "failed", "running"].includes(
    latest.status
  )
    ? latest.status
    : "failed";
  return {
    lastExecutionAt: new Date(
      latest.finishedAt ?? latest.startedAt
    ).toISOString(),
    routine: latest.routine,
    runId: Number(latest.id),
    status,
    sources,
    errors: errors.slice(0, 20),
  };
}

function findMetric(details: unknown, key: string): number {
  if (!details || typeof details !== "object") return 0;
  const record = details as Record<string, unknown>;
  if (typeof record[key] === "number") return Number(record[key]);
  for (const value of Object.values(record)) {
    const found = findMetric(value, key);
    if (found !== 0) return found;
  }
  return 0;
}

function findRecord(details: unknown, key: string): Record<string, number> {
  if (!details || typeof details !== "object") return {};
  const record = details as Record<string, unknown>;
  const direct = record[key];
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    return Object.fromEntries(
      Object.entries(direct)
        .filter(([, value]) => typeof value === "number")
        .map(([name, value]) => [name, Number(value)])
    );
  }
  for (const value of Object.values(record)) {
    const found = findRecord(value, key);
    if (Object.keys(found).length > 0) return found;
  }
  return {};
}

export type FreshnessState = "healthy" | "delayed" | "idle" | "critical" | "never";

type FreshnessInput = { isEnabled?: boolean; lastStatus?: string | null; circuitState?: string | null; lastEventAt?: Date | string | null };

function isStaleEvent(lastEventAt: Date | string | null | undefined, now: Date) {
  if (!lastEventAt) return true;
  return now.getTime() - new Date(lastEventAt).getTime() > 30 * 24 * 60 * 60 * 1000;
}
export type IngestionTimelineEntry = {
  id: string;
  runId: string;
  kind: "heartbeat" | "ingestion" | "retry" | "alert";
  timestamp: string;
  label: string;
  status: string;
  sourceKey: string | null;
};
export type DailyIngestionMetric = {
  date: string;
  label: string;
  runs: number;
  succeeded: number;
  failed: number;
  partial: number;
  receivedPosts: number;
  approvedPosts: number;
  structuredEvents: number;
  imported: number;
  persisted: number;
  filtered: number;
  rejectedPastEvents: number;
  rejectedAllowlist: number;
  zeroMediaRuns: number;
};

export function getFreshnessState(
  lastSuccessAt: Date | string | null | undefined,
  expectedMinutes: number,
  now = new Date(),
  context: FreshnessInput = {}
): FreshnessState {
  if (context.isEnabled === false) return "never";
  if (context.circuitState === "open") return "critical";
  if (!lastSuccessAt) return "never";
  const ageMinutes =
    Math.max(0, now.getTime() - new Date(lastSuccessAt).getTime()) / 60000;
  const expected = Math.max(60, expectedMinutes);
  if (ageMinutes <= expected * 2 && context.lastStatus === "succeeded" && isStaleEvent(context.lastEventAt, now)) return "idle";
  if (ageMinutes <= expected * 1.25) return "healthy";
  if (ageMinutes <= expected * 2) {
    return "delayed";
  }
  return "critical";
}

export function buildFreshnessForTest(
  input: Array<{
    sourceKey: string;
    lastSuccessAt: Date | string | null;
    expectedMinutes: number;
    isEnabled?: boolean;
    lastStatus?: string | null;
    circuitState?: string | null;
    lastEventAt?: Date | string | null;
  }>,
  now = new Date()
) {
  return input.map(item => ({
    ...item,
    state: getFreshnessState(item.lastSuccessAt, item.expectedMinutes, now, item),
  }));
}

export async function evaluateCriticalFreshnessAlerts(
  dbOverride?: Awaited<ReturnType<typeof getDb>>,
  now = new Date()
) {
  const db = dbOverride ?? (await getDb());
  if (!db) return { evaluated: 0, triggered: 0 };
  const sources = await db
    .select()
    .from(ingestionSources)
    .where(eq(ingestionSources.isEnabled, 1));
  let triggered = 0;
  for (const source of sources) {
    if (source.circuitState === "open") continue;
    const state = getFreshnessState(
      source.lastSuccessAt,
      source.frequencyMinutes,
      now
    );
    const alert = buildFreshnessCriticalAlert({
      sourceKey: source.sourceKey,
      sourceName: source.name,
      state,
      lastSuccessAt: source.lastSuccessAt,
      expectedMinutes: source.frequencyMinutes,
      now,
    });
    if (!alert) continue;
    await recordOperationalAlert({ dbOverride: db, ...alert });
    triggered += 1;
  }
  return { evaluated: sources.length, triggered };
}

function isInstagramRun(run: { routine: string; sourceKey: string | null }) {
  return run.sourceKey === "instagram" || run.routine === "instagram-agenda";
}

function isZeroMediaMetaRun(
  run: { routine: string; sourceKey: string | null },
  details: unknown
) {
  return isInstagramRun(run) && findMetric(details, "receivedPosts") === 0;
}

function saoPauloDayKey(date: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function buildDailyIngestionMetricsForTest(
  runs: Array<{
    routine: string;
    sourceKey: string | null;
    status: string;
    importedCount: number;
    startedAt: Date;
    details: unknown;
  }>,
  today = new Date()
): DailyIngestionMetric[] {
  const buckets = new Map<string, DailyIngestionMetric>();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(today.getTime() - offset * 24 * 60 * 60 * 1000);
    const key = saoPauloDayKey(date);
    buckets.set(key, {
      date: key,
      label: new Intl.DateTimeFormat("pt-BR", {
        timeZone: "America/Sao_Paulo",
        day: "2-digit",
        month: "2-digit",
      }).format(date),
      runs: 0,
      succeeded: 0,
      failed: 0,
      partial: 0,
      receivedPosts: 0,
      approvedPosts: 0,
      structuredEvents: 0,
      imported: 0,
      persisted: 0,
      filtered: 0,
      rejectedPastEvents: 0,
      rejectedAllowlist: 0,
      zeroMediaRuns: 0,
    });
  }
  for (const run of runs) {
    const bucket = buckets.get(saoPauloDayKey(new Date(run.startedAt)));
    if (!bucket) continue;
    const details = parseDetails(run.details);
    const rejection = rejectionMetrics(details);
    bucket.runs += 1;
    bucket.succeeded += run.status === "succeeded" ? 1 : 0;
    bucket.failed += run.status === "failed" ? 1 : 0;
    bucket.partial += run.status === "partial" ? 1 : 0;
    bucket.receivedPosts +=
      findMetric(details, "receivedPosts") || findMetric(details, "read");
    bucket.approvedPosts += findMetric(details, "approvedPosts");
    bucket.filtered +=
      findMetric(details, "filtered") ||
      Math.max(0, bucket.receivedPosts - bucket.approvedPosts);
    bucket.structuredEvents +=
      findMetric(details, "structuredEvents") ||
      findMetric(details, "structured");
    bucket.imported += Number(run.importedCount ?? 0);
    bucket.persisted +=
      findMetric(details, "persisted") || Number(run.importedCount ?? 0);
    bucket.rejectedPastEvents += rejection.rejectedPastEvents;
    bucket.rejectedAllowlist += rejection.rejectedAllowlist;
    bucket.zeroMediaRuns += isZeroMediaMetaRun(run, details) ? 1 : 0;
  }
  return Array.from(buckets.values());
}

function buildWeeklyTrend(
  runs: Array<{
    routine: string;
    sourceKey: string | null;
    status: string;
    importedCount: number;
    startedAt: Date;
    details: unknown;
  }>
) {
  const today = new Date();
  const buckets = new Map<string, DailyIngestionMetric>();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(today.getTime() - offset * 24 * 60 * 60 * 1000);
    const key = saoPauloDayKey(date);
    buckets.set(key, {
      date: key,
      label: new Intl.DateTimeFormat("pt-BR", {
        timeZone: "America/Sao_Paulo",
        day: "2-digit",
        month: "2-digit",
      }).format(date),
      runs: 0,
      succeeded: 0,
      failed: 0,
      partial: 0,
      receivedPosts: 0,
      approvedPosts: 0,
      structuredEvents: 0,
      imported: 0,
      persisted: 0,
      filtered: 0,
      rejectedPastEvents: 0,
      rejectedAllowlist: 0,
      zeroMediaRuns: 0,
    });
  }
  for (const run of runs) {
    const bucket = buckets.get(saoPauloDayKey(new Date(run.startedAt)));
    if (!bucket) continue;
    const details = parseDetails(run.details);
    bucket.runs += 1;
    bucket.succeeded += run.status === "succeeded" ? 1 : 0;
    bucket.failed += run.status === "failed" ? 1 : 0;
    bucket.partial += run.status === "partial" ? 1 : 0;
    bucket.imported += Number(run.importedCount ?? 0);
    bucket.persisted +=
      findMetric(details, "persisted") || Number(run.importedCount ?? 0);
    bucket.filtered +=
      findMetric(details, "filtered") ||
      Math.max(
        0,
        findMetric(details, "receivedPosts") -
          findMetric(details, "approvedPosts")
      );
    const rejection = rejectionMetrics(details);
    bucket.rejectedPastEvents += rejection.rejectedPastEvents;
    bucket.rejectedAllowlist += rejection.rejectedAllowlist;
    bucket.receivedPosts += findMetric(details, "receivedPosts");
    bucket.approvedPosts += findMetric(details, "approvedPosts");
    bucket.structuredEvents += findMetric(details, "structuredEvents");
    bucket.zeroMediaRuns += isZeroMediaMetaRun(run, details) ? 1 : 0;
  }
  return Array.from(buckets.values());
}

export type SourceErrorCategory = "waf" | "anti_bot" | "proxy" | "timeout_dns" | "meta_invalid_user" | "sandbox" | "other";

export type SourceTelemetry = {
  sourceKey: string;
  runs: number;
  successes: number;
  successRate: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
  simulatedExecutions: number;
  errors: { category: SourceErrorCategory; count: number }[];
};

export type TelemetryCategory = "success" | "parser" | "waf" | "network" | "meta_invalid_user";

export type WafPersistenceAlert = {
  sourceKey: string;
  consecutiveRuns: number;
  runIds: number[];
  latestBlockedAt: string;
  lastValidCaptureAt: string | null;
};

export function classifyIngestionRunCategoryForTest(input: { status: string; httpStatus?: number | null; details?: unknown }): TelemetryCategory {
  const text = JSON.stringify(input.details ?? "").toLowerCase();
  const status = Number(input.httpStatus ?? 0);
  if (/invalid user id|code\s*110|oauth(?:exception)?[^\n]*(?:110|invalid user)/.test(text)) return "meta_invalid_user";
  if (isWafBlockedFailure(status || null, text) || /bloqueado por waf|cloudflare|akamai|challenge|access denied/.test(text)) return "waf";
  if (/timeout|timed out|enotfound|eai_again|econnrefused|network|fetch failed|socket/.test(text) || [502, 504].includes(status)) return "network";
  if (input.status === "succeeded") return "success";
  return "parser";
}

export function findConsecutiveWafBlocksForTest(runs: Array<{ id: number; sourceKey: string | null; status: string; startedAt: string | Date; finishedAt?: string | Date | null; httpStatus?: number | null; details?: unknown }>, minimum = 3): WafPersistenceAlert[] {
  const bySource = new Map<string, typeof runs>();
  for (const run of runs) {
    if (!run.sourceKey) continue;
    const list = bySource.get(run.sourceKey) ?? [];
    list.push(run);
    bySource.set(run.sourceKey, list);
  }
  return Array.from(bySource.entries()).flatMap(([sourceKey, sourceRuns]) => {
    const ordered = [...sourceRuns].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
    const blocked = ordered.slice(0, minimum);
    if (blocked.length < minimum || blocked.some(run => classifyIngestionRunCategoryForTest(run) !== "waf")) return [];
    const lastValid = ordered.slice(minimum).find(run => classifyIngestionRunCategoryForTest(run) === "success");
    return [{ sourceKey, consecutiveRuns: blocked.length, runIds: blocked.map(run => Number(run.id)), latestBlockedAt: new Date(blocked[0].finishedAt ?? blocked[0].startedAt).toISOString(), lastValidCaptureAt: lastValid ? new Date(lastValid.finishedAt ?? lastValid.startedAt).toISOString() : null }];
  });
}

export type SourceTelemetryHistoryPoint = {
  date: string;
  label: string;
  sourceKey: string;
  runs: number;
  successes: number;
  successRate: number;
  simulatedExecutions: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
};

export function buildSourceTelemetryHistoryForTest(runs: Array<{ sourceKey: string | null; status: string; startedAt: string | Date; finishedAt?: string | Date | null; durationMs?: number | null; details?: unknown }>): SourceTelemetryHistoryPoint[] {
  const grouped = new Map<string, { date: string; sourceKey: string; runs: number; successes: number; simulatedExecutions: number; latencyTotal: number; latencyCount: number; latencies: number[] }>();
  for (const run of runs) {
    const sourceKey = run.sourceKey ?? "unknown";
    const startedAt = new Date(run.startedAt);
    if (Number.isNaN(startedAt.getTime())) continue;
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(startedAt);
    const key = `${date}:${sourceKey}`;
    const current = grouped.get(key) ?? { date, sourceKey, runs: 0, successes: 0, simulatedExecutions: 0, latencyTotal: 0, latencyCount: 0, latencies: [] };
    const isSandbox = /sandbox_restricted|previewmock/i.test(JSON.stringify(run.details ?? ""));
    current.runs += 1;
    if (isSandbox) current.simulatedExecutions += 1;
    else if (run.status === "succeeded") current.successes += 1;
    const measured = Number(run.durationMs ?? (run.finishedAt ? new Date(run.finishedAt).getTime() - startedAt.getTime() : 0));
    if (Number.isFinite(measured) && measured > 0) { current.latencyTotal += measured; current.latencyCount += 1; current.latencies.push(measured); }
    grouped.set(key, current);
  }
  return Array.from(grouped.values()).sort((a, b) => a.date.localeCompare(b.date) || a.sourceKey.localeCompare(b.sourceKey)).map(item => ({ date: item.date, label: new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" }).format(new Date(`${item.date}T12:00:00-03:00`)), sourceKey: item.sourceKey, runs: item.runs, successes: item.successes, successRate: item.runs - item.simulatedExecutions > 0 ? Number((item.successes / (item.runs - item.simulatedExecutions)).toFixed(4)) : 0, simulatedExecutions: item.simulatedExecutions, averageLatencyMs: item.latencyCount ? Math.round(item.latencyTotal / item.latencyCount) : 0, p95LatencyMs: item.latencies.length ? item.latencies.sort((a, b) => a - b)[Math.min(item.latencies.length - 1, Math.ceil(item.latencies.length * 0.95) - 1)] : 0 }));
}
export type WafProviderHistoryPoint = { date: string; label: string; sourceKey: string; provider: string; blocks: number };

function identifyWafProvider(details: unknown) {
  const text = JSON.stringify(details ?? "").toLowerCase();
  if (/cloudflare|cf-ray|checking your browser/.test(text)) return "Cloudflare";
  if (/akamai|reference\s*#\d+/.test(text)) return "Akamai";
  if (/imperva|incap_ses|visid_incap/.test(text)) return "Imperva";
  if (/sucuri/.test(text)) return "Sucuri";
  if (/fastly/.test(text)) return "Fastly";
  return "WAF não identificado";
}

export function buildWafProviderHistoryForTest(runs: Array<{ sourceKey: string | null; status: string; startedAt: string | Date; httpStatus?: number | null; details?: unknown }>): WafProviderHistoryPoint[] {
  const grouped = new Map<string, WafProviderHistoryPoint>();
  for (const run of runs) {
    const startedAt = new Date(run.startedAt);
    if (!run.sourceKey || Number.isNaN(startedAt.getTime())) continue;
    const detailsText = JSON.stringify(run.details ?? "");
    if (!isWafBlockedFailure(run.httpStatus ?? null, detailsText)) continue;
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(startedAt);
    const provider = identifyWafProvider(run.details);
    const key = `${date}:${run.sourceKey}:${provider}`;
    const current = grouped.get(key) ?? { date, label: new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" }).format(new Date(`${date}T12:00:00-03:00`)), sourceKey: run.sourceKey, provider, blocks: 0 };
    current.blocks += 1;
    grouped.set(key, current);
  }
  return Array.from(grouped.values()).sort((a, b) => a.date.localeCompare(b.date) || a.sourceKey.localeCompare(b.sourceKey) || a.provider.localeCompare(b.provider));
}

export const DEFAULT_PUBLIC_P95_THRESHOLD_MS = 3_000;
export const CRON_PUBLIC_P95_THRESHOLD_MS = 40_000;
export const INSTAGRAM_AGENDA_P95_THRESHOLD_MS = 20_000;
export const INSTAGRAM_APIFY_PENDING_P95_THRESHOLD_MS = 30_000;
export const MANUAL_AGENDA_P95_THRESHOLD_MS = 180_000;

export function getEffectiveSourceP95ThresholdForTest(source: { sourceKey?: string | null; kind?: string | null; p95LatencyThresholdMs?: number | null }) {
  if (source.sourceKey === "instagram:apify:pending") return INSTAGRAM_APIFY_PENDING_P95_THRESHOLD_MS;
  if (source.sourceKey === "manual" || source.sourceKey === "all") return MANUAL_AGENDA_P95_THRESHOLD_MS;
  const configured = Number(source.p95LatencyThresholdMs ?? 0);
  if (source.kind === "instagram" && (!Number.isFinite(configured) || configured <= DEFAULT_PUBLIC_P95_THRESHOLD_MS)) return INSTAGRAM_AGENDA_P95_THRESHOLD_MS;
  if (source.kind === "public" && (!Number.isFinite(configured) || configured <= 3_000)) {
    const fromEnv = Number.parseInt(process.env.PUBLIC_INGESTION_P95_THRESHOLD_MS ?? "", 10);
    return Number.isFinite(fromEnv) ? Math.min(60_000, Math.max(DEFAULT_PUBLIC_P95_THRESHOLD_MS, fromEnv)) : DEFAULT_PUBLIC_P95_THRESHOLD_MS;
  }
  return Number.isFinite(configured) && configured > 0 ? configured : 3_000;
}

export function isCronIngestionRoutineForTest(routine?: string | null) {
  return routine === "public-agenda" || routine === "full-agenda" || routine === "instagram-agenda" || routine?.startsWith("scheduled-") === true;
}

export function getEffectiveIngestionP95ThresholdForTest(run: { sourceKey?: string | null; routine?: string | null }, source?: { sourceKey?: string | null; kind?: string | null; p95LatencyThresholdMs?: number | null }) {
  const isInstagramScheduled = run.sourceKey === "instagram" && run.routine === "instagram-agenda";
  const isApifyRun = run.sourceKey?.startsWith("instagram:apify:") === true;
  if (isInstagramScheduled) return source ? getEffectiveSourceP95ThresholdForTest(source) : INSTAGRAM_AGENDA_P95_THRESHOLD_MS;
  if (isApifyRun) return INSTAGRAM_APIFY_PENDING_P95_THRESHOLD_MS;
  const isPublic = source?.kind === "public" || run.sourceKey === "public" || run.sourceKey?.startsWith("public:");
  if (isPublic && isCronIngestionRoutineForTest(run.routine)) return CRON_PUBLIC_P95_THRESHOLD_MS;
  if (isPublic) return DEFAULT_PUBLIC_P95_THRESHOLD_MS;
  return getEffectiveSourceP95ThresholdForTest(source ?? { sourceKey: run.sourceKey });
}

export function findConsecutiveP95PerformanceAlertsForTest(runs: Array<{ sourceKey: string | null; routine?: string | null; status: string; startedAt: string | Date; durationMs?: number | null }>, thresholdMs: number | Map<string, number> | ((run: { sourceKey: string | null; routine?: string | null }) => number) = 3000) {
  const bySource = new Map<string, Array<{ startedAt: number; durationMs: number; thresholdMs: number }>>();
  for (const run of runs) {
    if (run.status !== "succeeded") continue;
    const durationMs = Number(run.durationMs ?? 0);
    const startedAt = new Date(run.startedAt).getTime();
    if (!run.sourceKey || !Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(startedAt)) continue;
    const sourceThreshold = typeof thresholdMs === "function" ? thresholdMs(run) : typeof thresholdMs === "number" ? thresholdMs : thresholdMs.get(run.sourceKey) ?? (run.sourceKey === "instagram:apify:pending" ? INSTAGRAM_APIFY_PENDING_P95_THRESHOLD_MS : run.sourceKey === "manual" || run.sourceKey === "all" ? MANUAL_AGENDA_P95_THRESHOLD_MS : 3_000);
    const list = bySource.get(run.sourceKey) ?? [];
    list.push({ startedAt, durationMs, thresholdMs: sourceThreshold });
    bySource.set(run.sourceKey, list);
  }
  return Array.from(bySource.entries()).flatMap(([sourceKey, list]) => {
    const sortedRuns = list.sort((a, b) => b.startedAt - a.startedAt);
    const sourceThreshold = sortedRuns[0]?.thresholdMs ?? 3_000;
    if (sortedRuns.length < 2 || sortedRuns[0].durationMs <= sortedRuns[0].thresholdMs || sortedRuns[1].durationMs <= sortedRuns[1].thresholdMs) return [];
    const samples = sortedRuns.slice(0, 20).map(item => item.durationMs).sort((a, b) => a - b);
    const p95LatencyMs = samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)];
    return [{ sourceKey, p95LatencyMs, thresholdMs: sourceThreshold, consecutiveRuns: 2 }];
  });
}


export function buildSourceTelemetryForTest(runs: Array<{ sourceKey: string | null; status: string; durationMs?: number | null; httpStatus?: number | null; details: unknown }>): SourceTelemetry[] {
  const grouped = new Map<string, SourceTelemetry & { latencyTotal: number; latencyCount: number; latencies: number[]; categories: Record<string, number>; realRuns: number }>();
  for (const run of runs) {
    const sourceKey = run.sourceKey ?? "unknown";
    const current = grouped.get(sourceKey) ?? { sourceKey, runs: 0, successes: 0, successRate: 0, averageLatencyMs: 0, p95LatencyMs: 0, simulatedExecutions: 0, errors: [], latencyTotal: 0, latencyCount: 0, latencies: [], categories: {}, realRuns: 0 };
    const isSandbox = /sandbox_restricted|previewmock/i.test(JSON.stringify(run.details ?? ""));
    current.runs += 1;
    if (isSandbox) current.simulatedExecutions += 1;
    else { current.realRuns += 1; if (run.status === "succeeded") current.successes += 1; }
    const duration = Number(run.durationMs ?? 0);
    if (Number.isFinite(duration) && duration > 0) { current.latencyTotal += duration; current.latencyCount += 1; current.latencies.push(duration); }
    const text = JSON.stringify(run.details ?? "").toLowerCase();
    const status = Number(run.httpStatus ?? 0);
    let category: SourceErrorCategory | "none" = "none";
    if (text.includes("sandbox_restricted") || text.includes("previewmock")) category = "sandbox";
    else if (/invalid user id|code\s*110|oauth(?:exception)?[^\n]*(?:110|invalid user)/.test(text)) category = "meta_invalid_user";
    else if (isWafBlockedFailure(status || null, text) || /bloqueado por waf|cloudflare|akamai|challenge|access denied/.test(text)) category = "waf";
    else if ([429].includes(status) || /anti.?bot|forbidden/.test(text)) category = "anti_bot";
    else if ([502, 503, 504].includes(status) || /bad gateway|proxy|gateway|server error/.test(text)) category = "proxy";
    else if (/timeout|timed out|enotfound|eai_again|econnrefused|network/.test(text)) category = "timeout_dns";
    else if (run.status === "failed") category = "other";
    if (category !== "none") current.categories[category] = (current.categories[category] ?? 0) + 1;
    grouped.set(sourceKey, current);
  }
  return Array.from(grouped.values()).map(item => { const sorted = [...item.latencies].sort((a, b) => a - b); const p95LatencyMs = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0; return { sourceKey: item.sourceKey, runs: item.runs, successes: item.successes, successRate: item.realRuns ? Number((item.successes / item.realRuns).toFixed(4)) : 0, simulatedExecutions: item.simulatedExecutions, averageLatencyMs: item.latencyCount ? Math.round(item.latencyTotal / item.latencyCount) : 0, p95LatencyMs, errors: Object.entries(item.categories).map(([category, count]) => ({ category: category as SourceErrorCategory, count })) }; });
}

export function buildSourceReconciliationForTest(
  runs: Array<{
    sourceKey: string | null;
    importedCount: number;
    details: unknown;
  }>
) {
  const grouped = new Map<
    string,
    {
      sourceKey: string;
      read: number;
      filtered: number;
      persisted: number;
      duplicates: number;
      invalidCoordinates: number;
      outOfBoundsCoordinates: number;
      runs: number;
    }
  >();
  for (const run of runs) {
    const sourceKey = run.sourceKey ?? "unknown";
    const details = parseDetails(run.details);
    const current = grouped.get(sourceKey) ?? {
      sourceKey,
      read: 0,
      filtered: 0,
      persisted: 0,
      duplicates: 0,
      invalidCoordinates: 0,
      outOfBoundsCoordinates: 0,
      runs: 0,
    };
    const persisted = findMetric(details, "persisted") || Number(run.importedCount ?? 0);
    const detailsRecord = details && typeof details === "object" && !Array.isArray(details)
      ? details as Record<string, unknown>
      : {};
    const reconciliation = detailsRecord.reconciliation && typeof detailsRecord.reconciliation === "object"
      ? detailsRecord.reconciliation as Record<string, unknown>
      : undefined;
    const reconciliationCounts = reconciliation?.counts && typeof reconciliation.counts === "object"
      ? reconciliation.counts as Record<string, unknown>
      : undefined;
    const normalized = reconcileIngestionResult({
      read: Number(reconciliation?.read ?? (findMetric(details, "read") || findMetric(details, "receivedPosts"))),
      filtered: Number(reconciliationCounts?.filtered ?? reconciliation?.filtered ?? findMetric(details, "filtered")),
      persisted: Number(reconciliation?.persisted ?? persisted),
      duplicates: Number(reconciliation?.duplicates ?? findMetric(details, "duplicates")),
      missingCoordinates: Number(reconciliation?.missingCoordinates ?? findMetric(details, "missingCoordinates")),
      outOfBoundsCoordinates: Number(reconciliation?.outOfBoundsCoordinates ?? findMetric(details, "outOfBoundsCoordinates")),
      skippedByReason: reconciliation?.skippedByReason && typeof reconciliation.skippedByReason === "object"
        ? reconciliation.skippedByReason as Record<string, number>
        : undefined,
    });
    current.read += normalized.counts.read;
    current.filtered += normalized.counts.filtered;
    current.persisted += normalized.counts.persisted;
    current.duplicates += findMetric(details, "duplicates");
    current.invalidCoordinates += findMetric(details, "missingCoordinates");
    current.outOfBoundsCoordinates += findMetric(
      details,
      "outOfBoundsCoordinates"
    );
    current.runs += 1;
    grouped.set(sourceKey, current);
  }
  return Array.from(grouped.values()).sort((a, b) => b.persisted - a.persisted);
}

export function serializeIngestionRunForTest(
  run: typeof ingestionRuns.$inferSelect
) {
  return {
    id: Number(run.id),
    routine: String(run.routine ?? ""),
    sourceKey: run.sourceKey == null ? null : String(run.sourceKey),
    status: String(run.status),
    importedCount: Number(run.importedCount ?? 0),
    failedCount: Number(run.failedCount ?? 0),
    durationMs: run.durationMs == null ? null : Number(run.durationMs),
    httpStatus: run.httpStatus == null ? null : Number(run.httpStatus),
    counts: run.counts == null ? null : String(run.counts),
    details: run.details == null ? null : String(run.details),
    telemetryCategory: classifyIngestionRunCategoryForTest({ status: String(run.status), httpStatus: run.httpStatus, details: run.details }),
    startedAt: new Date(run.startedAt).toISOString(),
    finishedAt:
      run.finishedAt == null ? null : new Date(run.finishedAt).toISOString(),
  };
}

export function serializeOperationalAlertForTest(alert: {
  id: number;
  integration: string;
  severity: string;
  alertType: string | null;
  slaMinutes: number | null;
  runId: string | null;
  title: string;
  message: string;
  isResolved: number;
  createdAt: Date;
}) {
  return {
    id: Number(alert.id),
    integration: String(alert.integration ?? ""),
    severity: String(alert.severity),
    alertType: alert.alertType == null ? null : String(alert.alertType),
    slaMinutes: alert.slaMinutes == null ? null : Number(alert.slaMinutes),
    runId: alert.runId == null ? null : String(alert.runId),
    title: String(alert.title ?? ""),
    message: String(alert.message ?? ""),
    isResolved: Number(alert.isResolved ?? 0),
    createdAt: new Date(alert.createdAt).toISOString(),
  };
}

function buildWeeklyOperationalSummary(runs: Array<{ details: unknown }>) {
  const summary = {
    runs: runs.length,
    retries: 0,
    fallbackList: 0,
    duplicates: 0,
    missingCoordinates: 0,
    outOfBoundsCoordinates: 0,
    inconsistentRuns: 0,
    degradedRuns: 0,
    rejectedEvents: 0,
    rejectedPastEvents: 0,
    rejectedOtherReasons: 0,
  };
  for (const run of runs) {
    const details = parseDetails(run.details);
    summary.retries += findMetric(details, "retries");
    summary.fallbackList += findMetric(details, "fallbackList");
    summary.duplicates += findMetric(details, "duplicates");
    summary.missingCoordinates += findMetric(details, "missingCoordinates");
    summary.outOfBoundsCoordinates += findMetric(
      details,
      "outOfBoundsCoordinates"
    );
    summary.inconsistentRuns +=
      findMetric(details, "consistent") === 0 && findMetric(details, "read") > 0
        ? 1
        : 0;
    summary.degradedRuns += findMetric(details, "degraded") > 0 ? 1 : 0;
    const rejection = rejectionMetrics(details);
    summary.rejectedEvents += rejection.rejectedEvents;
    summary.rejectedPastEvents += rejection.rejectedPastEvents;
    summary.rejectedOtherReasons += rejection.rejectedOtherReasons;
  }
  return summary;
}

export type FilteredStoriesSortColumn = "date" | "source" | "status";
export type FilteredStoriesSortDirection = "asc" | "desc";
export type FilteredStoriesSortRule = { column: FilteredStoriesSortColumn; direction: FilteredStoriesSortDirection };

export type FilteredStoriesFilter = {
  offset?: number;
  limit?: number;
  reason?: string;
  username?: string;
  status?: "pending" | "approved";
  from?: string;
  to?: string;
  sort?: FilteredStoriesSortRule[];
};

export type FilteredStoryRecord = {
  id: string;
  runId: number;
  username: string;
  mediaOrigin: "story" | "highlight";
  imageUrl: string;
  sourceUrl: string;
  postedAt: string | null;
  expiresAt: string | null;
  ocrText: string;
  rawText: string;
  reasons: string[];
  status: "pending" | "approved";
  approvedBy: string | null;
  approvedAt: string | null;
};

export type FilteredStoryAuditRecord = {
  action: "ocr_edit" | "approval";
  previousText: string | null;
  nextText: string | null;
  status: string | null;
  actorOpenId: string;
  createdAt: string;
};

function safeIsoDate(value: unknown) {
  if (value == null || value === "") return null;
  const date = new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeFilteredStory(value: unknown, runId: number): FilteredStoryRecord | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const id = String(item.id ?? "").trim();
  if (!id || !Number.isInteger(runId) || runId <= 0) return null;
  return {
    id: id.slice(0, 500),
    runId,
    username: String(item.username ?? "").slice(0, 160),
    mediaOrigin: item.mediaOrigin === "highlight" ? "highlight" : "story",
    imageUrl: typeof item.imageUrl === "string" ? item.imageUrl.slice(0, 1000) : "",
    sourceUrl: typeof item.sourceUrl === "string" ? item.sourceUrl.slice(0, 1000) : "",
    postedAt: safeIsoDate(item.postedAt),
    expiresAt: safeIsoDate(item.expiresAt),
    ocrText: String(item.ocrText ?? "").slice(0, 5000),
    rawText: String(item.rawText ?? "").slice(0, 5000),
    reasons: Array.isArray(item.reasons) ? item.reasons.slice(0, 20).map(reason => String(reason).slice(0, 240)) : [],
    status: item.status === "approved" ? "approved" : "pending",
    approvedBy: item.approvedBy == null ? null : String(item.approvedBy).slice(0, 160),
    approvedAt: safeIsoDate(item.approvedAt),
  };
}

function compareFilteredStories(a: FilteredStoryRecord, b: FilteredStoryRecord, sortBy: FilteredStoriesSortColumn, direction: FilteredStoriesSortDirection) {
  const multiplier = direction === "asc" ? 1 : -1;
  if (sortBy === "source") return a.username.localeCompare(b.username, "pt-BR") * multiplier;
  if (sortBy === "status") return a.status.localeCompare(b.status, "pt-BR") * multiplier;
  const aTime = a.postedAt ? new Date(a.postedAt).getTime() : 0;
  const bTime = b.postedAt ? new Date(b.postedAt).getTime() : 0;
  return (aTime - bTime) * multiplier;
}

function matchesFilteredStory(story: FilteredStoryRecord, filters: FilteredStoriesFilter) {
  const reason = filters.reason?.trim().toLowerCase();
  if (reason && !story.reasons.some(candidate => candidate.toLowerCase().includes(reason))) return false;
  const username = filters.username?.trim().toLowerCase();
  if (username && !story.username.toLowerCase().includes(username)) return false;
  if (filters.status && story.status !== filters.status) return false;
  const storyDate = story.postedAt ? new Date(story.postedAt).getTime() : NaN;
  const fromTime = filters.from ? new Date(`${filters.from}T00:00:00.000Z`).getTime() : null;
  const toTime = filters.to ? new Date(`${filters.to}T23:59:59.999Z`).getTime() : null;
  if (fromTime !== null && (!Number.isFinite(storyDate) || storyDate < fromTime)) return false;
  if (toTime !== null && (!Number.isFinite(storyDate) || storyDate > toTime)) return false;
  return true;
}

export function sortFilteredStoriesForTest(stories: FilteredStoryRecord[], sort: FilteredStoriesSortRule[] = [{ column: "date", direction: "desc" }]) {
  return stories.slice().sort((a, b) => { for (const rule of sort) { const result = compareFilteredStories(a, b, rule.column, rule.direction); if (result !== 0) return result; } return 0; });
}

export async function listAllFilteredStories(filters: FilteredStoriesFilter = {}) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ id: ingestionRuns.id, details: ingestionRuns.details, startedAt: ingestionRuns.startedAt }).from(ingestionRuns).orderBy(desc(ingestionRuns.startedAt)).limit(500);
  const stories: FilteredStoryRecord[] = [];
  for (const row of rows) {
    const parsed = parseDetails(row.details);
    const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    const instagram = root.instagram && typeof root.instagram === "object" && !Array.isArray(root.instagram) ? root.instagram as Record<string, unknown> : {};
    const rawStories = Array.isArray(instagram.filteredStories) ? instagram.filteredStories : [];
    for (const rawStory of rawStories) {
      const story = normalizeFilteredStory(rawStory, Number(row.id));
      if (story && matchesFilteredStory(story, filters)) stories.push(story);
    }
  }
  return sortFilteredStoriesForTest(stories, filters.sort?.length ? filters.sort : [{ column: "date", direction: "desc" }]);
}

export async function listFilteredStoriesPage(filters: FilteredStoriesFilter = {}) {
  const offset = Math.max(0, Math.trunc(filters.offset ?? 0));
  const limit = Math.min(100, Math.max(1, Math.trunc(filters.limit ?? 25)));
  const all = await listAllFilteredStories(filters);
  const items = all.slice(offset, offset + limit);
  const nextOffset = offset + items.length < all.length ? offset + items.length : null;
  return { items, total: all.length, offset, limit, nextOffset, hasNextPage: nextOffset !== null };
}

function csvCell(value: unknown) {
  const text = value == null ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

export function buildFilteredStoriesCsv(stories: FilteredStoryRecord[]) {
  const headers = ["id", "run_id", "username", "media_origin", "image_url", "source_url", "posted_at", "expires_at", "ocr_text", "raw_text", "reasons", "status", "approved_by", "approved_at"];
  const rows = stories.map(story => [story.id, story.runId, story.username, story.mediaOrigin, story.imageUrl, story.sourceUrl, story.postedAt, story.expiresAt, story.ocrText, story.rawText, story.reasons.join(" | "), story.status, story.approvedBy, story.approvedAt].map(csvCell).join(","));
  return `\uFEFF${headers.map(csvCell).join(",")}\n${rows.join("\n")}${rows.length ? "\n" : ""}`;
}

export async function listFilteredStoryAuditPage(storyId: string, offset = 0, limit = 20) {
  const db = await getDb();
  const safeOffset = Math.max(0, Math.trunc(offset));
  const safeLimit = Math.min(50, Math.max(1, Math.trunc(limit)));
  if (!db) return { items: [] as FilteredStoryAuditRecord[], total: 0, offset: safeOffset, limit: safeLimit, nextOffset: null as number | null, hasNextPage: false };
  const rows = await db.select({ action: ingestionStoryAuditLogs.action, previousText: ingestionStoryAuditLogs.previousText, nextText: ingestionStoryAuditLogs.nextText, status: ingestionStoryAuditLogs.status, actorOpenId: ingestionStoryAuditLogs.actorOpenId, createdAt: ingestionStoryAuditLogs.createdAt }).from(ingestionStoryAuditLogs).where(eq(ingestionStoryAuditLogs.storyId, storyId)).orderBy(desc(ingestionStoryAuditLogs.createdAt)).limit(safeLimit).offset(safeOffset);
  const countRows = await db.select({ count: sql<number>`count(*)` }).from(ingestionStoryAuditLogs).where(eq(ingestionStoryAuditLogs.storyId, storyId));
  const total = Number(countRows[0]?.count ?? 0) || 0;
  const items = rows.map(row => ({ action: row.action, previousText: row.previousText ?? null, nextText: row.nextText ?? null, status: row.status ?? null, actorOpenId: String(row.actorOpenId), createdAt: new Date(row.createdAt).toISOString() }));
  const nextOffset = safeOffset + items.length < total ? safeOffset + items.length : null;
  return { items, total, offset: safeOffset, limit: safeLimit, nextOffset, hasNextPage: nextOffset !== null };
}

export async function getFilteredStoryDetail(storyId: string, filters: FilteredStoriesFilter = {}) {
  const story = (await listAllFilteredStories(filters)).find(item => item.id === storyId) ?? null;
  const db = await getDb();
  if (!db) return { story, history: [] as FilteredStoryAuditRecord[] };
  const rows = await db.select({ action: ingestionStoryAuditLogs.action, previousText: ingestionStoryAuditLogs.previousText, nextText: ingestionStoryAuditLogs.nextText, status: ingestionStoryAuditLogs.status, actorOpenId: ingestionStoryAuditLogs.actorOpenId, createdAt: ingestionStoryAuditLogs.createdAt }).from(ingestionStoryAuditLogs).where(eq(ingestionStoryAuditLogs.storyId, storyId)).orderBy(desc(ingestionStoryAuditLogs.createdAt)).limit(100);
  return { story, history: rows.map(row => ({ action: row.action, previousText: row.previousText ?? null, nextText: row.nextText ?? null, status: row.status ?? null, actorOpenId: String(row.actorOpenId), createdAt: new Date(row.createdAt).toISOString() })) };
}

export async function approveFilteredInstagramStory(input: { runId: number; storyId: string; approvedBy: string; approvedAt?: string }) {
  const db = await getDb();
  if (!db) throw new Error("Banco de dados indisponível.");
  const [row] = await db.select({ details: ingestionRuns.details }).from(ingestionRuns).where(eq(ingestionRuns.id, input.runId)).limit(1);
  if (!row) throw new Error("Execução de ingestão não encontrada.");
  let details: unknown = {};
  try { details = parseJsonObjectColumn(row.details, "Detalhes da execução"); } catch { throw new Error("Detalhes da execução estão inválidos."); }
  if (!details || typeof details !== "object" || Array.isArray(details)) throw new Error("Detalhes da execução estão inválidos.");
  const root = details as Record<string, unknown>;
  const instagram = root.instagram && typeof root.instagram === "object" && !Array.isArray(root.instagram) ? root.instagram as Record<string, unknown> : null;
  const stories = instagram && Array.isArray(instagram.filteredStories) ? instagram.filteredStories : null;
  const index = stories?.findIndex(item => item && typeof item === "object" && String((item as Record<string, unknown>).id ?? "") === input.storyId) ?? -1;
  if (!instagram || !stories || index < 0) throw new Error("Story filtrado não encontrado.");
  const current = stories[index] as Record<string, unknown>;
  const nextStories = stories.slice();
  const approvedAt = input.approvedAt ?? new Date().toISOString();
  nextStories[index] = { ...current, status: "approved", approvedBy: input.approvedBy.slice(0, 160), approvedAt };
  await db.update(ingestionRuns).set({ details: JSON.stringify({ ...root, instagram: { ...instagram, filteredStories: nextStories } }).slice(0, 20000) }).where(eq(ingestionRuns.id, input.runId));
  await db.insert(ingestionStoryAuditLogs).values({ storyId: input.storyId.slice(0, 500), runId: input.runId, action: "approval", previousText: null, nextText: null, status: "pending->approved", actorOpenId: input.approvedBy.slice(0, 160) });
  return { success: true as const, runId: input.runId, storyId: input.storyId, status: "approved" as const, approvedBy: input.approvedBy.slice(0, 160), approvedAt };
}

export async function updateIngestionRunOcrText(input: { runId: number; entryIndex: number; ocrText: string; changedByOpenId: string }) {
  const db = await getDb();
  if (!db) throw new Error("Banco de dados indisponível.");
  const [row] = await db.select({ details: ingestionRuns.details }).from(ingestionRuns).where(eq(ingestionRuns.id, input.runId)).limit(1);
  if (!row) throw new Error("Execução de ingestão não encontrada.");
  let details: unknown = {};
  try { details = parseJsonObjectColumn(row.details, "Detalhes da execução"); } catch { throw new Error("Detalhes da execução estão inválidos."); }
  if (!details || typeof details !== "object" || Array.isArray(details)) throw new Error("Detalhes da execução estão inválidos.");
  const root = details as Record<string, unknown>;
  const instagram = root.instagram && typeof root.instagram === "object" && !Array.isArray(root.instagram) ? root.instagram as Record<string, unknown> : null;
  const audit = instagram && Array.isArray(instagram.ocrAudit) ? instagram.ocrAudit : null;
  const current = audit?.[input.entryIndex];
  if (!instagram || !audit || !current || typeof current !== "object" || Array.isArray(current)) throw new Error("Entrada OCR não encontrada.");
  const nextAudit = audit.slice();
  const previousText = String((current as Record<string, unknown>).ocrText ?? "").slice(0, 5000);
  const nextText = input.ocrText.trim().slice(0, 5000);
  const storyId = String((current as Record<string, unknown>).id ?? `ocr-${input.runId}-${input.entryIndex}`).slice(0, 500);
  nextAudit[input.entryIndex] = { ...(current as Record<string, unknown>), ocrText: nextText };
  const nextDetails = { ...root, instagram: { ...instagram, ocrAudit: nextAudit } };
  await db.update(ingestionRuns).set({ details: JSON.stringify(nextDetails).slice(0, 20000) }).where(eq(ingestionRuns.id, input.runId));
  await db.insert(ingestionStoryAuditLogs).values({ storyId, runId: input.runId, action: "ocr_edit", previousText, nextText, status: null, actorOpenId: input.changedByOpenId.slice(0, 160) });
  return { success: true as const, runId: input.runId, entryIndex: input.entryIndex, ocrText: nextText };
}

export async function reprocessIngestionRunOcr(input: { runId: number; entryIndex: number; changedByOpenId: string }) {
  const db = await getDb();
  if (!db) throw new Error("Banco de dados indisponível.");
  const [row] = await db.select({ details: ingestionRuns.details }).from(ingestionRuns).where(eq(ingestionRuns.id, input.runId)).limit(1);
  if (!row) throw new Error("Execução de ingestão não encontrada.");
  let details: unknown = {};
  try { details = parseJsonObjectColumn(row.details, "Detalhes da execução"); } catch { throw new Error("Detalhes da execução estão inválidos."); }
  if (!details || typeof details !== "object" || Array.isArray(details)) throw new Error("Detalhes da execução estão inválidos.");
  const root = details as Record<string, unknown>;
  const instagram = root.instagram && typeof root.instagram === "object" && !Array.isArray(root.instagram) ? root.instagram as Record<string, unknown> : null;
  const audit = instagram && Array.isArray(instagram.ocrAudit) ? instagram.ocrAudit : null;
  const current = audit?.[input.entryIndex];
  if (!instagram || !audit || !current || typeof current !== "object" || Array.isArray(current)) throw new Error("Entrada OCR não encontrada.");
  const currentRecord = current as Record<string, unknown>;
  const imageUrl = String(currentRecord.imageUrl ?? currentRecord.thumbnailUrl ?? "").trim();
  if (!imageUrl.startsWith("https://")) throw new Error("A entrada OCR não possui uma imagem ou thumbnail válida.");
  const previousText = String(currentRecord.ocrText ?? "").slice(0, 5000);
  const nextText = (await extractOcrText(imageUrl)).trim().slice(0, 5000);
  const nextAudit = audit.slice();
  nextAudit[input.entryIndex] = { ...currentRecord, ocrText: nextText };
  await db.update(ingestionRuns).set({ details: JSON.stringify({ ...root, instagram: { ...instagram, ocrAudit: nextAudit } }).slice(0, 20000) }).where(eq(ingestionRuns.id, input.runId));
  const storyId = String(currentRecord.id ?? `ocr-${input.runId}-${input.entryIndex}`).slice(0, 500);
  await db.insert(ingestionStoryAuditLogs).values({ storyId, runId: input.runId, action: "ocr_edit", previousText, nextText, status: "ocr_reprocessed", actorOpenId: input.changedByOpenId.slice(0, 160) });
  return { success: true as const, runId: input.runId, entryIndex: input.entryIndex, ocrText: nextText };
}

export async function startIngestionRun(input: {
  routine: string;
  sourceKey?: string;
}) {
  try {
    const db = await getDb();
    if (!db) return undefined;
    const result = await db
      .insert(ingestionRuns)
      .values({
        routine: input.routine.slice(0, 64),
        sourceKey: input.sourceKey?.slice(0, 255),
        status: "running",
      })
      .returning({ id: ingestionRuns.id });
    return result[0]?.id;
  } catch (error) {
    console.warn("[Ingestion reports] Could not start run record:", error);
    return undefined;
  }
}

export type IngestionCounts = {
  read: number;
  filtered: number;
  persisted: number;
  rejectedEvents: number;
  rejectedPastEvents: number;
  rejectedOtherReasons: number;
  [key: string]: number;
};

export function getPastEventRejectionThreshold() {
  const raw = Number(
    process.env.INGESTION_PAST_DATE_REJECTION_THRESHOLD ?? "0.5"
  );
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.5;
}

function rejectionMetrics(details: unknown) {
  const reasons = findRecord(details, "rejectionReasons");
  const rejectedPastEvents = Math.max(0, Number(reasons.past_event ?? 0));
  const rejectedEvents = Math.max(
    rejectedPastEvents,
    Object.values(reasons).reduce(
      (sum, value) => sum + Math.max(0, Number(value) || 0),
      0
    )
  );
  const rejectedAllowlist = Math.max(
    0,
    findMetric(details, "outsideTargetVenue") ||
      findMetric(details, "outside_target_venue")
  );
  return {
    rejectedEvents,
    rejectedPastEvents,
    rejectedAllowlist,
    rejectedOtherReasons: Math.max(0, rejectedEvents - rejectedPastEvents),
  };
}

export function normalizeIngestionCountsForTest(input: {
  counts?: Partial<IngestionCounts>;
  details?: unknown;
  importedCount?: number;
}): IngestionCounts {
  return normalizeCounts(input);
}

function normalizeCounts(input: {
  counts?: Partial<IngestionCounts>;
  details?: unknown;
  importedCount?: number;
}): IngestionCounts {
  const details =
    input.details && typeof input.details === "object"
      ? (input.details as Record<string, unknown>)
      : {};
  const nested =
    details.result && typeof details.result === "object"
      ? (details.result as Record<string, unknown>)
      : details;
  const read = Number(
    input.counts?.read ?? nested.receivedPosts ?? nested.read ?? 0
  );
  const approved = Number(
    input.counts?.approved ?? nested.approvedPosts ?? nested.approved ?? 0
  );
  const structured = Number(
    input.counts?.structured ??
      nested.structuredEvents ??
      nested.structured ??
      0
  );
  const persisted = Number(
    input.counts?.persisted ?? nested.imported ?? input.importedCount ?? 0
  );
  const incomingReconciliation = nested.reconciliation && typeof nested.reconciliation === "object" && !Array.isArray(nested.reconciliation)
    ? nested.reconciliation as Record<string, unknown>
    : undefined;
  const incomingCounts = incomingReconciliation?.counts && typeof incomingReconciliation.counts === "object" && !Array.isArray(incomingReconciliation.counts)
    ? incomingReconciliation.counts as Record<string, unknown>
    : {};
  const canonicalRead = Number(incomingReconciliation?.read ?? read);
  const canonicalPersisted = Number(incomingReconciliation?.persisted ?? persisted);
  const filtered = Number(
    incomingCounts.filtered ?? incomingReconciliation?.filtered ?? input.counts?.filtered ?? Math.max(0, canonicalRead - approved)
  );
  const rejection = rejectionMetrics(input.details);
  const normalized = reconcileIngestionResult({
    read: canonicalRead,
    filtered,
    persisted: canonicalPersisted,
    duplicates: Number(incomingReconciliation?.duplicates ?? input.counts?.duplicates ?? 0),
    skippedByReason: findRecord(input.details, "rejectionReasons"),
  });
  return {
    ...input.counts,
    read: normalized.counts.read,
    filtered: normalized.counts.filtered,
    persisted: normalized.counts.persisted,
    approved,
    structured,
    rejectedEvents: Number(
      input.counts?.rejectedEvents ?? rejection.rejectedEvents
    ),
    rejectedPastEvents: Number(
      input.counts?.rejectedPastEvents ?? rejection.rejectedPastEvents
    ),
    rejectedOtherReasons: Number(
      input.counts?.rejectedOtherReasons ?? rejection.rejectedOtherReasons
    ),
  };
}

export async function setIngestionRunDetails(runId: number, details: Record<string, unknown>) {
  const db = await getDb();
  if (!db) return false;
  const [existing] = await db.select({ details: ingestionRuns.details }).from(ingestionRuns).where(eq(ingestionRuns.id, runId)).limit(1);
  await db.update(ingestionRuns).set({ details: serializeIngestionDetails(mergeIngestionRunDetails(existing?.details, details)).slice(0, 20000) }).where(eq(ingestionRuns.id, runId));
  return true;
}

/** Atualizações de status nunca devem apagar referências do provedor já capturadas. */
export function mergeIngestionRunDetails(existing: unknown, incoming: Record<string, unknown>) {
  let previous: Record<string, unknown> = {};
  try {
    const parsed = typeof existing === "string" ? JSON.parse(existing) : existing;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) previous = parsed as Record<string, unknown>;
  } catch {
    // Detalhes legados inválidos não impedem a persistência dos novos dados.
  }
  return { ...previous, ...incoming };
}

export async function linkIngestionRunToApifyActor(input: { runId: number; actorRunId: string }) {
  const db = await getDb();
  if (!db) return false;
  await db.update(ingestionRuns).set({ sourceKey: `instagram:apify:${input.actorRunId}`.slice(0, 255) }).where(eq(ingestionRuns.id, input.runId));
  return true;
}

export async function findIngestionRunByApifyActor(actorRunId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const [run] = await db.select().from(ingestionRuns).where(eq(ingestionRuns.sourceKey, `instagram:apify:${actorRunId}`.slice(0, 255))).limit(1);
  return run;
}

export async function findIngestionRunById(runId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const [run] = await db.select().from(ingestionRuns).where(eq(ingestionRuns.id, runId)).limit(1);
  return run;
}

export async function listOpenIngestionRunsByRoutine(routine: string, limit = 10) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(ingestionRuns)
    .where(and(eq(ingestionRuns.routine, routine), isNull(ingestionRuns.finishedAt)))
    .orderBy(asc(ingestionRuns.startedAt))
    .limit(Math.min(25, Math.max(1, Math.trunc(limit))));
}

export const INSTAGRAM_STALE_RUN_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export function isInstagramRunStale(startedAt: Date | string, now = new Date(), maxAgeMs = INSTAGRAM_STALE_RUN_MAX_AGE_MS) {
  const started = new Date(startedAt).getTime();
  return Number.isFinite(started) && now.getTime() - started >= maxAgeMs;
}

export const SCHEDULED_INSTAGRAM_STALE_RUN_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export type ReconciledExpiredIngestionRun = {
  id: number;
  routine: string;
  startedAt: Date;
};

/**
 * Libera locks lógicos deixados por invocações serverless encerradas antes do
 * finally. A expiração é deliberadamente independente do conteúdo de details:
 * QUEUED, RUNNING ou details nulo são igualmente runs abertos após duas horas.
 */
export async function reconcileExpiredIngestionRuns(options: { now?: Date; maxAgeMs?: number } = {}) {
  const db = await getDb();
  if (!db) return { reconciledCount: 0, runIds: [] as number[], pendingCount: 0, pendingRunIds: [] as number[] };
  const now = options.now ?? new Date();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? Math.max(1, Number(options.maxAgeMs)) : SCHEDULED_INSTAGRAM_STALE_RUN_MAX_AGE_MS;
  const cutoff = new Date(now.getTime() - maxAgeMs);
  const staleRuns = await db.select({ id: ingestionRuns.id, routine: ingestionRuns.routine, startedAt: ingestionRuns.startedAt, details: ingestionRuns.details })
    .from(ingestionRuns)
    .where(and(isNull(ingestionRuns.finishedAt), lt(ingestionRuns.startedAt, cutoff)));
  const runIds: number[] = [];
  for (const run of staleRuns) {
    const result = await db.update(ingestionRuns).set({
      status: "failed",
      failedCount: 1,
      durationMs: Math.max(0, now.getTime() - new Date(run.startedAt).getTime()),
      httpStatus: 504,
      details: serializeIngestionDetails(mergeIngestionRunDetails(run.details, {
        error: "timeout_exceeded_2h",
        message: "A execução permaneceu aberta por mais de 2 horas e foi encerrada automaticamente.",
        reconciliation: { stale: true, timeoutExceeded: true, reason: "timeout_exceeded_2h", routine: run.routine },
        trigger: "reconciliation",
      })).slice(0, 20000),
      finishedAt: now,
    }).where(and(eq(ingestionRuns.id, run.id), isNull(ingestionRuns.finishedAt), lt(ingestionRuns.startedAt, cutoff)));
    const affected = Number((result as { rowCount?: number; affectedRows?: number } | undefined)?.rowCount ?? (result as { affectedRows?: number } | undefined)?.affectedRows ?? 1);
    if (affected <= 0) continue;
    runIds.push(run.id);
    await recordOperationalAlert({
      dbOverride: db,
      integration: "pipeline",
      severity: "CRITICAL",
      alertType: "ingestion_run_timeout",
      runId: run.id,
      title: "Execução de ingestão encerrada por timeout",
      message: `A execução ${run.id} (${run.routine}) permaneceu aberta por mais de 2 horas e foi encerrada com timeout_exceeded_2h.`,
    });
  }
  if (staleRuns.length === 0) {
    await db.update(operationalAlerts).set({ isResolved: 1, updatedAt: now }).where(and(eq(operationalAlerts.alertType, "ingestion_run_timeout"), eq(operationalAlerts.isResolved, 0)));
  }
  return { reconciledCount: runIds.length, runIds, pendingCount: 0, pendingRunIds: [] as number[] };
}

/** Compatibilidade para chamadores existentes; a política agora é comum a todas as rotinas. */
export async function reconcileStaleIngestionRuns(options: { now?: Date; maxAgeMs?: number } = {}) {
  return reconcileExpiredIngestionRuns(options);
}

/**
 * Serverless invocations can be terminated before the worker reaches its
 * catch/finally block. Reconcile the synchronous scheduled ledger on the next
 * invocation instead of leaving the dashboard permanently in "running".
 */
export async function reconcileStaleInstagramAgendaRuns(options: { now?: Date; maxAgeMs?: number } = {}) {
  return reconcileExpiredIngestionRuns(options);
}

export async function reconcileStaleInstagramRuns(options: { now?: Date; maxAgeMs?: number } = {}) {
  return reconcileExpiredIngestionRuns(options);
}

export async function finishIngestionRun(
  id: number | undefined,
  input: {
    status: Exclude<RunStatus, "running">;
    importedCount?: number;
    failedCount?: number;
    details?: unknown;
    routine?: string;
    sourceKey?: string;
    durationMs?: number;
    httpStatus?: number;
    counts?: Partial<IngestionCounts>;
    onlyIfOpen?: boolean;
  }
) {
  if (!id) return;
  try {
    const db = await getDb();
    if (!db) return;
    const [existing] = await db
      .select({ startedAt: ingestionRuns.startedAt, details: ingestionRuns.details })
      .from(ingestionRuns)
      .where(eq(ingestionRuns.id, id))
      .limit(1);
    const finishedAt = new Date();
    const durationMs = Math.max(
      0,
      Math.round(
        input.durationMs ??
          (existing?.startedAt
            ? finishedAt.getTime() - new Date(existing.startedAt).getTime()
            : 0)
      )
    );
    const counts = normalizeCounts(input);
    const rawDetails = input.details !== undefined
      ? (typeof input.details === "string" ? JSON.parse(input.details) : input.details as Record<string, unknown>)
      : undefined;
    const incomingReconciliation = rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails) && rawDetails.reconciliation && typeof rawDetails.reconciliation === "object"
      ? rawDetails.reconciliation as Record<string, unknown>
      : undefined;
    const incomingCounts = incomingReconciliation?.counts && typeof incomingReconciliation.counts === "object"
      ? incomingReconciliation.counts as Record<string, unknown>
      : {};
    const normalizedReconciliation = reconcileIngestionResult({
      read: Number(incomingReconciliation?.read ?? counts.read),
      filtered: Number(incomingCounts.filtered ?? incomingReconciliation?.filtered ?? counts.filtered),
      persisted: Number(incomingReconciliation?.persisted ?? incomingCounts.persisted ?? counts.persisted),
      duplicates: Number(incomingReconciliation?.duplicates ?? counts.duplicates),
      missingCoordinates: Number(incomingReconciliation?.missingCoordinates ?? 0),
      outOfBoundsCoordinates: Number(incomingReconciliation?.outOfBoundsCoordinates ?? 0),
      skippedByReason: incomingReconciliation?.skippedByReason && typeof incomingReconciliation.skippedByReason === "object"
        ? incomingReconciliation.skippedByReason as Record<string, number>
        : rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails) && rawDetails.rejectionReasons && typeof rawDetails.rejectionReasons === "object"
          ? rawDetails.rejectionReasons as Record<string, number>
          : undefined,
      degraded: input.status === "partial" || input.status === "failed",
      retries: Number(incomingReconciliation?.retries ?? 0),
      fallbackList: Number(incomingReconciliation?.fallbackList ?? 0),
    });
    const canonicalCounts: IngestionCounts = {
      ...counts,
      read: normalizedReconciliation.counts.read,
      filtered: normalizedReconciliation.counts.filtered,
      persisted: normalizedReconciliation.counts.persisted,
      duplicates: normalizedReconciliation.duplicates,
    };
    const serializedCounts = serializeIngestionCounts(canonicalCounts);
    const effectiveStatus = input.status === "succeeded" && normalizedReconciliation.consistent === false
      ? "partial"
      : input.status;
    const detailsWithReconciliation = rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
      ? { ...rawDetails, reconciliation: normalizedReconciliation }
      : rawDetails;
    const mergedDetails = input.details !== undefined
      ? input.routine === "discovery-scan"
        ? detailsWithReconciliation
        : mergeIngestionRunDetails(existing?.details, detailsWithReconciliation as Record<string, unknown>)
      : undefined;
    const serializedDetails =
      input.details !== undefined
        ? serializeRoutineDetails(mergedDetails, input.routine ?? "generic").slice(0, input.routine === "discovery-scan" ? 8192 : 20000)
        : null;
    const updateResult = await db
      .update(ingestionRuns)
      .set({
        status: effectiveStatus,
        importedCount: input.importedCount ?? counts.persisted,
        failedCount: input.failedCount ?? 0,
        durationMs,
        httpStatus: input.httpStatus ?? (effectiveStatus === "failed" ? 500 : 200),
        counts: serializedCounts,
        details: serializedDetails,
        finishedAt,
      })
      .where(input.onlyIfOpen
        ? and(eq(ingestionRuns.id, id), isNull(ingestionRuns.finishedAt))
        : eq(ingestionRuns.id, id));
    if (input.onlyIfOpen) {
      const affected = Number((updateResult as { rowCount?: number; affectedRows?: number } | undefined)?.rowCount ?? (updateResult as { affectedRows?: number } | undefined)?.affectedRows ?? 1);
      if (affected <= 0) return false;
    }
    const sourceSummaries = buildIngestionSourceReportSummaries(input.details);
    await Promise.all(sourceSummaries.map(async summary => {
      try {
        await recordIngestionSourceReportSummary(summary.sourceKey, summary.message, db);
      } catch (error) {
        const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name ?? "Error") : "Error";
        console.warn("[Ingestion reports] Could not update source report summary", { sourceKey: summary.sourceKey, error: name });
      }
    }));
    const failureText = serializedDetails ?? "";
    const criticalMetaReason = classifyCriticalMetaReason(failureText);
    if (criticalMetaReason) {
      void sendCriticalMetaAlert({ reason: criticalMetaReason }).catch(error =>
        console.warn(
          "[Meta alert] Webhook delivery failed:",
          error instanceof Error ? error.message : "unknown"
        )
      );
      await recordOperationalAlert({
        dbOverride: db,
        integration: "meta",
        severity: "CRITICAL",
        alertType: "credential_blocked",
        runId: id,
        title: "Credenciais Meta exigem renovação",
        message: `A integração Meta registrou ${criticalMetaReason}. Renove manualmente o token de acesso do Instagram.`,
      });
    }
    const reconciliation =
      input.details && typeof input.details === "object"
        ? (
            input.details as {
              reconciliation?: {
                consistent?: boolean;
                read?: number;
                persisted?: number;
                duplicates?: number;
                missingCoordinates?: number;
                outOfBoundsCoordinates?: number;
                allKnownSkipped?: number;
                reconciliationGap?: number;
                skippedByReason?: Record<string, number>;
                issues?: string[];
              };
            }
          ).reconciliation
        : undefined;
    const structuredPersistenceAlert = buildStructuredPersistenceMismatchAlert({
      sourceKey: input.sourceKey ?? input.routine ?? "pipeline",
      routineName: input.routine ?? undefined,
      runId: id,
      structured: counts.structured,
      persisted: counts.persisted,
      rejectionReasons: findRecord(input.details, "rejectionReasons"),
    });
    if (structuredPersistenceAlert) {
      await recordOperationalAlert({
        dbOverride: db,
        ...structuredPersistenceAlert,
        runId: id,
      });
    }
    if (reconciliation) {
      const reconciliationAlert = buildReconciliationDivergenceAlert({
        sourceKey: input.sourceKey ?? input.routine ?? "pipeline",
        runId: id,
        consistent: reconciliation.consistent !== false,
        allKnownSkipped: typeof reconciliation.allKnownSkipped === "number" ? reconciliation.allKnownSkipped : undefined,
        reconciliationGap: typeof reconciliation.reconciliationGap === "number" ? reconciliation.reconciliationGap : undefined,
        issues: reconciliation.issues ?? [],
        read: Number(reconciliation.read ?? counts.read),
        persisted: Number(reconciliation.persisted ?? counts.persisted),
        duplicates: Number(reconciliation.duplicates ?? 0),
        missingCoordinates: Number(reconciliation.missingCoordinates ?? 0),
        outOfBoundsCoordinates: Number(
          reconciliation.outOfBoundsCoordinates ?? 0
        ),
      });
      if (reconciliationAlert)
        await recordOperationalAlert({
          dbOverride: db,
          ...reconciliationAlert,
          runId: id,
        });
    }
    if (input.status === "failed" && isCriticalIngestionFailure(failureText)) {
      await recordOperationalAlert({
        dbOverride: db,
        integration: "pipeline",
        title: "Falha crítica na ingestão",
        message: `A rotina ${id} registrou timeout ou erro HTTP 5xx: ${failureText}`,
      });
    }
    const runShape = {
      routine: input.routine ?? "",
      sourceKey: input.sourceKey ?? null,
    };
    if (
      input.status === "succeeded" &&
      isZeroMediaMetaRun(runShape, input.details)
    ) {
      await recordOperationalAlert({
        dbOverride: db,
        integration: "meta",
        title: "Meta respondeu HTTP 200 sem mídias",
        message:
          "A API oficial da Meta respondeu HTTP 200, mas não retornou mídias para os perfis monitorados. Verifique permissões do Business Discovery, vínculo Página–Instagram e validade do token.",
      });
    }
    return true;
  } catch (error) {
    console.warn("[Ingestion reports] Could not finish run record:", error);
    return false;
  }
}

export type MetaIntegrationStatus = {
  status: "active" | "degraded" | "failed" | "never";
  lastSuccessfulSync: string | null;
  lastAttempt: string | null;
};

export function buildMetaIntegrationStatusForTest(
  runs: Array<{ status: string; startedAt: Date; finishedAt?: Date | null }>
): MetaIntegrationStatus {
  const ordered = [...runs].sort(
    (a, b) => b.startedAt.getTime() - a.startedAt.getTime()
  );
  const latest = ordered[0];
  const successful = ordered.find(run => run.status === "succeeded");
  const status =
    latest?.status === "succeeded"
      ? "active"
      : latest?.status === "failed"
        ? "failed"
        : latest
          ? "degraded"
          : "never";
  return {
    status,
    lastSuccessfulSync: successful
      ? (successful.finishedAt ?? successful.startedAt).toISOString()
      : null,
    lastAttempt: latest ? latest.startedAt.toISOString() : null,
  };
}

export function normalizeReportForTransport<T>(payload: T): T {
  return JSON.parse(
    JSON.stringify(payload, (_key, value: unknown) => {
      if (typeof value === "bigint") return Number(value);
      if (value instanceof Error)
        return { name: value.name, message: value.message.slice(0, 240) };
      return value;
    })
  ) as T;
}

export type RoutineScheduleStatus = {
  routine: "full-agenda" | "instagram-agenda" | "public-agenda";
  label: string;
  sourceKey: "all" | "instagram" | "public";
  enabled: boolean;
  cronExpression: string | null;
  timezone: string | null;
  nextExecutionAt: string | null;
  lastExecutionAt: string | null;
  lastAttemptStatus: string | null;
  lastRunId: number | null;
  metadataSource: "heartbeat" | "heartbeat-derived" | "unavailable";
};

function cronLocalParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return {
    hour: Number(parts.find(part => part.type === "hour")?.value ?? -1),
    minute: Number(parts.find(part => part.type === "minute")?.value ?? -1),
  };
}

/** Supports the five-field daily/hourly expressions used by WeekendVibes. */
export function getNextCronExecutionAtForTest(expression: string | null | undefined, now = new Date(), timeZone = "America/Sao_Paulo") {
  const fields = String(expression ?? "").trim().split(/\s+/);
  if (fields.length !== 5 || fields[2] !== "*" || fields[3] !== "*" || fields[4] !== "*") return null;
  const minute = Number(fields[0]);
  const hour = Number(fields[1]);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59 || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const cursor = new Date(now.getTime() + 60_000);
  cursor.setSeconds(0, 0);
  for (let index = 0; index < 8 * 24 * 60; index += 1) {
    const parts = cronLocalParts(cursor, timeZone);
    if (parts.hour === hour && parts.minute === minute) return cursor.toISOString();
    cursor.setTime(cursor.getTime() + 60_000);
  }
  return null;
}

export async function listRoutineScheduleStatus(): Promise<
  RoutineScheduleStatus[]
> {
  const definitions = [
    {
      routine: "full-agenda" as const,
      sourceKey: "all" as const,
      label: "Agenda completa — manual/legado",
      path: "/api/scheduled/ingest-full-agenda",
      fallbackCron: null,
    },
    {
      routine: "instagram-agenda" as const,
      sourceKey: "instagram" as const,
      label: "Instagram — Agenda da Semana",
      path: "/api/scheduled/ingest-instagram",
      fallbackCron: "30 5 * * *",
    },
    {
      routine: "public-agenda" as const,
      sourceKey: "public" as const,
      label: "Fontes públicas — Agenda",
      path: "/api/scheduled/ingest-public-sources",
      fallbackCron: "0 5 * * *",
    },
  ];
  const db = await getDb();
  const latestRuns = db
    ? await db
        .select({
          id: ingestionRuns.id,
          routine: ingestionRuns.routine,
          sourceKey: ingestionRuns.sourceKey,
          status: ingestionRuns.status,
          startedAt: ingestionRuns.startedAt,
          finishedAt: ingestionRuns.finishedAt,
        })
        .from(ingestionRuns)
        .orderBy(desc(ingestionRuns.startedAt))
        .limit(100)
    : [];
  let jobs: Awaited<ReturnType<typeof listHeartbeatJobs>>["jobs"] = [];
  let heartbeatAvailable = true;
  try {
    jobs = (await listHeartbeatJobs("", { page: 1, pageSize: 100 })).jobs;
  } catch (error) {
    heartbeatAvailable = false;
    console.warn(
      "[Ingestion reports] Could not load Heartbeat schedules:",
      error instanceof Error ? error.message.slice(0, 180) : "unknown error"
    );
  }
  return definitions.map(definition => {
    const job = jobs.find(
      item =>
        item.callbackPath === definition.path ||
        item.name.toLowerCase().includes(definition.routine)
    );
    const dedicatedRun = latestRuns.find(item => item.sourceKey === definition.sourceKey || item.routine === definition.routine);
    const legacyRun = definition.routine !== "full-agenda" ? latestRuns.find(item => item.routine === "full-agenda") : undefined;
    const run = dedicatedRun ?? legacyRun;
    const fallbackScheduled = !job && definition.routine === "full-agenda";
    const timezone = job?.timezone ?? "America/Sao_Paulo";
    const enabled = job ? job.isEnable : Boolean(definition.fallbackCron) || fallbackScheduled;
    return {
      routine: definition.routine,
      label: definition.label,
      sourceKey: definition.sourceKey,
      enabled,
      cronExpression: job?.cronExpression ?? definition.fallbackCron,
      timezone,
      nextExecutionAt: enabled ? (job?.nextExecutionAt ?? getNextCronExecutionAtForTest(job?.cronExpression ?? definition.fallbackCron, new Date(), timezone)) : null,
      lastExecutionAt: run
        ? new Date(run.finishedAt ?? run.startedAt).toISOString()
        : (job?.lastExecutedAt ?? null),
      lastAttemptStatus: run?.status ?? job?.status ?? null,
      lastRunId: run?.id ?? null,
      metadataSource: job
        ? "heartbeat"
        : heartbeatAvailable
          ? "heartbeat-derived"
          : "unavailable",
    };
  });
}

export type IngestionReportFilters = {
  periodDays?: 7 | 15 | 30 | 90 | "all";
  routine?: "instagram-agenda" | "public-agenda" | "manual-reprocess";
  status?: "running" | "succeeded" | "partial" | "failed";
  trigger?: "manual" | "scheduled";
  runId?: number;
    sourceKey?: string;
  executionKind?: "all" | "real" | "simulated";
  telemetryCategory?: TelemetryCategory;
};
function isSandboxExecution(details: unknown) {
  return /sandbox_restricted|previewmock/i.test(JSON.stringify(parseDetails(details) ?? ""));
}
function runTrigger(details: unknown): "manual" | "scheduled" {
  const parsed = parseDetails(details);
  return parsed &&
    typeof parsed === "object" &&
    (parsed as Record<string, unknown>).trigger === "manual"
    ? "manual"
    : "scheduled";
}

export function findConsecutiveFailureAlertsForTest(
  runs: Array<{
    id: number;
    routine: string;
    sourceKey: string | null;
    status: string;
    startedAt: Date | string;
    details: unknown;
  }>,
  minimum = 2
) {
  const ordered = [...runs].sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
  );
  const byRoutine = new Map<string, typeof ordered>();
  for (const run of ordered) {
    const key = run.routine || run.sourceKey || "unknown";
    const list = byRoutine.get(key) ?? [];
    list.push(run);
    byRoutine.set(key, list);
  }
  return Array.from(byRoutine.entries()).flatMap(([routine, items]) => {
    const failed = items.filter(
      item =>
        item.status === "failed" &&
        (() => {
          const details = parseDetails(item.details);
          return (
            details &&
            typeof details === "object" &&
            ((details as Record<string, unknown>).retryExhausted === true ||
              Number((details as Record<string, unknown>).retries ?? 0) >= 2)
          );
        })()
    );
    if (failed.length < minimum) return [];
    return [
      {
        routine,
        count: failed.length,
        runIds: failed.slice(0, minimum).map(item => item.id),
        latestStartedAt: new Date(failed[0].startedAt).toISOString(),
      },
    ];
  });
}

export function findConsecutivePartialAlertsForTest(
  runs: Array<{ id: number; routine: string; sourceKey: string | null; status: string; startedAt: Date | string; httpStatus?: number | null; details: unknown }>,
  minimum = 2,
) {
  const ordered = [...runs].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  const byRoutine = new Map<string, typeof ordered>();
  for (const run of ordered) {
    const key = run.routine || run.sourceKey || "unknown";
    const list = byRoutine.get(key) ?? [];
    list.push(run);
    byRoutine.set(key, list);
  }
  return Array.from(byRoutine.entries()).flatMap(([routine, items]) => {
    const isQualifyingPartial = (item: (typeof items)[number]) => {
      if (item.status !== "partial" || (item.httpStatus != null && item.httpStatus >= 400)) return false;
      const text = JSON.stringify(parseDetails(item.details) ?? "");
      return !/\b(?:http|status|statusCode|httpStatus)\s*[:=]?\s*5\d\d|\b5\d\d\b|timeout|network|fetch failed/i.test(text);
    };
    const partials: typeof items = [];
    for (const item of items) {
      if (!isQualifyingPartial(item)) break;
      partials.push(item);
    }
    if (partials.length < minimum) return [];
    return [{ routine, count: partials.length, runIds: partials.slice(0, minimum).map(item => item.id), latestStartedAt: new Date(partials[0].startedAt).toISOString() }];
  });
}
export async function listIngestionReport(
  size = 20,
  filters: IngestionReportFilters = {}
) {
  const db = await getDb();
  if (!db) {
    // Banco indisponível não significa catálogo vazio. Retornar zeros aqui
    // fazia o painel parecer saudável e escondia a causa operacional.
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "O banco de dados do relatório operacional está indisponível. Tente novamente em instantes.",
    });
  }
  const safeSize = Math.min(Math.max(size, 1), 50);
  const periodDays = filters.periodDays ?? 7;
  const reportDiagnostics: string[] = [];
  const cutoff = periodDays === "all" ? null : toPostgresDateParameter(new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000), "report_cutoff");
  const sqlFilters = cutoff ? [gte(ingestionRuns.startedAt, cutoff)] : [];
  if (filters.routine)
    sqlFilters.push(eq(ingestionRuns.routine, filters.routine));
  if (filters.status) sqlFilters.push(eq(ingestionRuns.status, filters.status));
  if (filters.runId) sqlFilters.push(eq(ingestionRuns.id, filters.runId));
  if (filters.sourceKey)
    sqlFilters.push(eq(ingestionRuns.sourceKey, filters.sourceKey));
  const runsRaw = await db
    .select({
      id: ingestionRuns.id,
      routine: ingestionRuns.routine,
      sourceKey: ingestionRuns.sourceKey,
      status: ingestionRuns.status,
      importedCount: ingestionRuns.importedCount,
      failedCount: ingestionRuns.failedCount,
      durationMs: ingestionRuns.durationMs,
      httpStatus: ingestionRuns.httpStatus,
      counts: sql<string | null>`substring(${ingestionRuns.counts} from 1 for 20000)`,
      details: sql<string | null>`substring(${ingestionRuns.details} from 1 for 20000)`,
      startedAt: ingestionRuns.startedAt,
      finishedAt: ingestionRuns.finishedAt,
    })
    .from(ingestionRuns)
    .where(and(...sqlFilters))
    .orderBy(desc(ingestionRuns.startedAt))
    .limit(Math.max(safeSize * 4, 100));
  const runs = runsRaw
    .filter(
      run => (!filters.trigger || runTrigger(run.details) === filters.trigger) &&
        (filters.executionKind === "all" || !filters.executionKind || (filters.executionKind === "simulated" ? isSandboxExecution(run.details) : !isSandboxExecution(run.details))) &&
        (!filters.telemetryCategory || classifyIngestionRunCategoryForTest({ status: String(run.status), httpStatus: run.httpStatus, details: run.details }) === filters.telemetryCategory)
    )
    .slice(0, safeSize);
  const trendRunsRaw = await db
    .select({
      id: ingestionRuns.id,
      routine: ingestionRuns.routine,
      sourceKey: ingestionRuns.sourceKey,
      status: ingestionRuns.status,
      importedCount: ingestionRuns.importedCount,
      failedCount: ingestionRuns.failedCount,
      durationMs: ingestionRuns.durationMs,
      httpStatus: ingestionRuns.httpStatus,
      counts: sql<string | null>`substring(${ingestionRuns.counts} from 1 for 20000)`,
      details: sql<string | null>`substring(${ingestionRuns.details} from 1 for 20000)`,
      startedAt: ingestionRuns.startedAt,
      finishedAt: ingestionRuns.finishedAt,
    })
    .from(ingestionRuns)
    .where(cutoff ? gte(ingestionRuns.startedAt, cutoff) : undefined)
    .orderBy(desc(ingestionRuns.startedAt))
    .limit(500);
  const trendRuns = trendRunsRaw.filter(run => filters.executionKind === "all" || !filters.executionKind || (filters.executionKind === "simulated" ? isSandboxExecution(run.details) : !isSandboxExecution(run.details)));
  const metaRunsStage = await runReportStage("meta-status", [], async () => db
    .select({
      status: ingestionRuns.status,
      startedAt: ingestionRuns.startedAt,
      finishedAt: ingestionRuns.finishedAt,
      routine: ingestionRuns.routine,
      sourceKey: ingestionRuns.sourceKey,
      details: ingestionRuns.details,
    })
    .from(ingestionRuns)
    .where(or(eq(ingestionRuns.sourceKey, "instagram"), eq(ingestionRuns.routine, "instagram-agenda"), eq(ingestionRuns.routine, "full-agenda")))
    .orderBy(desc(ingestionRuns.startedAt))
    .limit(100));
  const metaRuns = metaRunsStage.value;
  if (metaRunsStage.diagnostic) reportDiagnostics.push(metaRunsStage.diagnostic);
  const metaStatusRuns = metaRuns.flatMap(run => {
    if (run.routine !== "full-agenda") return [{ status: String(run.status), startedAt: run.startedAt, finishedAt: run.finishedAt }];
    const root = parseDetails(run.details);
    const summary = root && typeof root === "object" && (root as Record<string, unknown>).automationSummary && typeof (root as Record<string, unknown>).automationSummary === "object"
      ? (root as Record<string, unknown>).automationSummary as Record<string, unknown>
      : root && typeof root === "object" ? root as Record<string, unknown> : {};
    const source = Array.isArray(summary.sources) ? summary.sources.find(item => item && typeof item === "object" && (item as Record<string, unknown>).sourceKey === "instagram") as Record<string, unknown> | undefined : undefined;
    const status = source ? (Array.isArray(source.errors) && source.errors.length > 0 ? "partial" : "succeeded") : String(run.status);
    return [{ status, startedAt: run.startedAt, finishedAt: run.finishedAt }];
  });
  const alertsStage = await runReportStage("operational-alerts", [], async () => db
    .select({
      id: operationalAlerts.id,
      integration: operationalAlerts.integration,
      severity: operationalAlerts.severity,
      alertType: operationalAlerts.alertType,
      slaMinutes: operationalAlerts.slaMinutes,
      runId: operationalAlerts.runId,
      title: operationalAlerts.title,
      message: operationalAlerts.message,
      isResolved: operationalAlerts.isResolved,
      createdAt: operationalAlerts.createdAt,
    })
    .from(operationalAlerts)
    .orderBy(desc(operationalAlerts.createdAt))
    .limit(safeSize));
  const alerts = alertsStage.value;
  if (alertsStage.diagnostic) reportDiagnostics.push(alertsStage.diagnostic);
  const totalsStage = await runReportStage("run-totals", [{ succeeded: 0, failed: 0, partial: 0, imported: 0 }], async () => db
    .select({
      succeeded: sql<number>`count(*) filter (where ${ingestionRuns.status} = 'succeeded')`,
      failed: sql<number>`count(*) filter (where ${ingestionRuns.status} = 'failed')`,
      partial: sql<number>`count(*) filter (where ${ingestionRuns.status} = 'partial')`,
      imported: sql<number>`coalesce(sum(${ingestionRuns.importedCount}), 0)`,
    })
    .from(ingestionRuns));
  const [totals] = totalsStage.value;
  if (totalsStage.diagnostic) reportDiagnostics.push(totalsStage.diagnostic);
  const sourceConfigsStage = await runReportStage("ingestion-sources", [], async () => db.select().from(ingestionSources));
  const sourceConfigs = sourceConfigsStage.value;
  if (sourceConfigsStage.diagnostic) reportDiagnostics.push(sourceConfigsStage.diagnostic);
  const eventActivityStage = await runReportStage("event-activity", [], async () => db
    .select({ sourceType: events.sourceType, lastEventAt: sql<Date>`max(${events.createdAt})` })
    .from(events)
    .where(eq(events.isArchived, 0))
    .groupBy(events.sourceType));
  const eventActivityRows = eventActivityStage.value;
  if (eventActivityStage.diagnostic) reportDiagnostics.push(eventActivityStage.diagnostic);
  const lastEventByType = new Map(eventActivityRows.map(row => [String(row.sourceType ?? ""), row.lastEventAt]));
  const sourceLastEventAt = (sourceKey: string) => {
    const types = sourceKey.startsWith("instagram:")
      ? ["instagram_agenda_weekend", "instagram_story", "instagram_highlight"]
      : sourceKey.startsWith("public:") ? [sourceKey.slice("public:".length)] : [sourceKey];
    return types.map(type => lastEventByType.get(type)).filter(Boolean).sort((a, b) => new Date(b!).getTime() - new Date(a!).getTime())[0] ?? null;
  };
  const sourceMetricGroups = new Map<string, { imported: number; runs: number; failed: number; realSuccesses: number; simulated: number }>();
  for (const run of trendRuns) {
    const sourceKey = String(run.sourceKey ?? "unknown");
    const current = sourceMetricGroups.get(sourceKey) ?? { imported: 0, runs: 0, failed: 0, realSuccesses: 0, simulated: 0 };
    const simulated = isSandboxExecution(run.details);
    current.runs += 1;
    current.imported += Number(run.importedCount ?? 0);
    if (run.status === "failed") current.failed += 1;
    if (simulated) current.simulated += 1;
    else if (run.status === "succeeded") current.realSuccesses += 1;
    sourceMetricGroups.set(sourceKey, current);
  }
  const sourceMetrics = Array.from(sourceMetricGroups.entries()).map(([sourceKey, value]) => ({
    sourceKey,
    imported: value.imported,
    runs: value.runs,
    failed: value.failed,
    realSuccesses: value.realSuccesses,
    simulatedExecutions: value.simulated,
    realCoverage: value.runs > 0 ? Number((value.realSuccesses / value.runs).toFixed(4)) : 0,
  }));
  const sourceTelemetry = buildSourceTelemetryForTest(trendRuns.map(run => ({ sourceKey: run.sourceKey, status: String(run.status), durationMs: run.durationMs, httpStatus: run.httpStatus, details: run.details })));
  const wafPersistentAlerts = findConsecutiveWafBlocksForTest(trendRuns.map(run => ({ id: Number(run.id), sourceKey: run.sourceKey, status: String(run.status), startedAt: run.startedAt, finishedAt: run.finishedAt, httpStatus: run.httpStatus, details: run.details })));
  const sourceTelemetryHistory = buildSourceTelemetryHistoryForTest(trendRuns.map(run => ({ sourceKey: run.sourceKey, status: String(run.status), startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: run.durationMs, details: run.details })));
  const wafProviderHistory = buildWafProviderHistoryForTest(trendRuns.map(run => ({ sourceKey: run.sourceKey, status: String(run.status), startedAt: run.startedAt, httpStatus: run.httpStatus, details: run.details })));
  const freshnessStage = await runReportStage("freshness", [], async () => sourceConfigs.map(source => {
    const lastEventAt = sourceLastEventAt(source.sourceKey);
    return {
      sourceKey: source.sourceKey,
      name: source.name,
      kind: source.kind,
      lastSuccessAt: toSafeIsoDate(source.lastSuccessAt),
      lastValidCaptureAt: toSafeIsoDate(source.lastSuccessAt),
      lastEventAt: toSafeIsoDate(lastEventAt),
      expectedMinutes: source.frequencyMinutes,
      state: getFreshnessState(source.lastSuccessAt, source.frequencyMinutes, new Date(), {
        isEnabled: source.isEnabled === 1,
        lastStatus: source.lastStatus,
        circuitState: source.circuitState,
        lastEventAt,
      }),
    };
  }));
  const freshness = freshnessStage.value;
  if (freshnessStage.diagnostic) reportDiagnostics.push(freshnessStage.diagnostic);
  const feedLastSuccess = trendRuns
    .filter(run => run.status === "succeeded")
    .sort(
      (a, b) =>
        new Date(b.finishedAt ?? b.startedAt).getTime() -
        new Date(a.finishedAt ?? a.startedAt).getTime()
    )[0];
  freshness.unshift({
    sourceKey: "feed",
    name: "Feed geral",
    kind: "public",
    lastSuccessAt: feedLastSuccess
      ? new Date(
          feedLastSuccess.finishedAt ?? feedLastSuccess.startedAt
        ).toISOString()
      : null,
    lastValidCaptureAt: feedLastSuccess
      ? new Date(feedLastSuccess.finishedAt ?? feedLastSuccess.startedAt).toISOString()
      : null,
    lastEventAt: null,
    expectedMinutes: 1440,
    state: getFreshnessState(
      feedLastSuccess?.finishedAt ?? feedLastSuccess?.startedAt,
      1440
    ),
  });
  const timeline: IngestionTimelineEntry[] = runs.flatMap(run => {
    const details = parseDetails(run.details);
    const retryCount = findMetric(details, "retries");
    const base: IngestionTimelineEntry[] = [
      {
        id: `run-${run.id}-start`,
        runId: String(run.id),
        kind: "heartbeat",
        timestamp: new Date(run.startedAt).toISOString(),
        label: `${run.routine} iniciado`,
        status: run.status,
        sourceKey: run.sourceKey,
      },
    ];
    const finish: IngestionTimelineEntry[] = run.finishedAt
      ? [
          {
            id: `run-${run.id}-finish`,
            runId: String(run.id),
            kind: "ingestion",
            timestamp: new Date(run.finishedAt).toISOString(),
            label: `${run.routine} ${run.status}`,
            status: run.status,
            sourceKey: run.sourceKey,
          },
        ]
      : [];
    const retries: IngestionTimelineEntry[] =
      retryCount > 0
        ? [
            {
              id: `run-${run.id}-retry`,
              runId: String(run.id),
              kind: "retry",
              timestamp: new Date(
                run.finishedAt ?? run.startedAt
              ).toISOString(),
              label: `${retryCount} retry(s) registrado(s)`,
              status: run.status,
              sourceKey: run.sourceKey,
            },
          ]
        : [];
    return [...base, ...retries, ...finish];
  });
  timeline.push(
    ...alerts.map(alert => ({
      id: `alert-${alert.id}`,
      runId: alert.runId ?? "—",
      kind: "alert" as const,
      timestamp: new Date(alert.createdAt).toISOString(),
      label: alert.title,
      status: alert.severity,
      sourceKey: alert.integration,
    }))
  );
  timeline.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
  timeline.splice(80);
  const serializableRuns = runs.map(serializeIngestionRunForTest);
  const serializableAlerts = alerts.map(serializeOperationalAlertForTest);
  const consecutiveFailures = findConsecutiveFailureAlertsForTest(
    runs.map(run => ({
      id: Number(run.id),
      routine: String(run.routine ?? ""),
      sourceKey: run.sourceKey == null ? null : String(run.sourceKey),
      status: String(run.status),
      startedAt: new Date(run.startedAt),
      details: run.details,
    }))
  );
  const repeatedPartials = findConsecutivePartialAlertsForTest(
    trendRuns.map(run => ({
      id: Number(run.id),
      routine: String(run.routine ?? ""),
      sourceKey: run.sourceKey == null ? null : String(run.sourceKey),
      status: String(run.status),
      startedAt: new Date(run.startedAt),
      httpStatus: run.httpStatus,
      details: run.details,
    }))
  );
  const criticalAlerts = serializableAlerts.filter(
    alert =>
      alert.severity === "CRITICAL" ||
      isCriticalIngestionFailure(`${alert.title} ${alert.message}`)
  );
  const automationStatus = buildAutomationStatusSnapshot(
    runs.map(run => ({
      id: Number(run.id),
      routine: String(run.routine ?? ""),
      sourceKey: run.sourceKey == null ? null : String(run.sourceKey),
      status: String(run.status),
      startedAt: new Date(run.startedAt),
      finishedAt: run.finishedAt ? new Date(run.finishedAt) : null,
      details: run.details,
    }))
  );
  const scheduleStage = await runReportStage("routine-schedule", [], () => listRoutineScheduleStatus());
  if (scheduleStage.diagnostic) reportDiagnostics.push(scheduleStage.diagnostic);
  return normalizeReportForTransport({
    runs: serializableRuns,
    alerts: serializableAlerts,
    criticalAlerts,
    consecutiveFailures,
    repeatedPartials,
    wafPersistentAlerts,
    sourceMetrics,
    sourceTelemetry,
    sourceTelemetryHistory,
    wafProviderHistory,
    freshness,
    timeline,
    reconciliationBySource: buildSourceReconciliationForTest(trendRuns),
    weeklyTrend: buildWeeklyTrend(trendRuns),
    weeklySummary: buildWeeklyOperationalSummary(trendRuns),
    metaStatus: buildMetaIntegrationStatusForTest(metaStatusRuns),
    scheduleStatus: scheduleStage.value,
    automationStatus,
    diagnostics: reportDiagnostics,
    filterEvaluatedAt: new Date().toISOString(),
    pastEventRejectionThreshold: getPastEventRejectionThreshold(),
    totals: {
      succeeded: Number(totals?.succeeded ?? 0),
      failed: Number(totals?.failed ?? 0),
      partial: Number(totals?.partial ?? 0),
      imported: Number(totals?.imported ?? 0),
    },
  });
}

export function sanitizeReprocessErrorForTest(error: unknown) {
  if (error instanceof InstagramIntegrationFailure) {
    const status = getMetaFailureStatus(error);
    const suffix = status ? ` (HTTP ${status})` : "";
    return `Falha na integração ${error.integration}${suffix}`;
  }
  if (error instanceof Error) return error.message.slice(0, 240);
  return "Falha desconhecida durante o reprocessamento";
}

export function createSanitizedReprocessErrorForTest(error: unknown) {
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: sanitizeReprocessErrorForTest(error),
  });
}

export function normalizeManualReprocessResultForTest(input: unknown) {
  const value =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const counts =
    value.counts && typeof value.counts === "object"
      ? (value.counts as Record<string, unknown>)
      : {};
  return {
    ok: value.ok === true,
    sourceKey: value.sourceKey === "instagram" ? "instagram" : "public",
    routine:
      value.routine === "instagram-agenda"
        ? "instagram-agenda"
        : "manual-reprocess",
    imported: Number.isFinite(Number(value.imported))
      ? Number(value.imported)
      : 0,
    counts: {
      read: Number.isFinite(Number(counts.read)) ? Number(counts.read) : 0,
      filtered: Number.isFinite(Number(counts.filtered))
        ? Number(counts.filtered)
        : 0,
      persisted: Number.isFinite(Number(counts.persisted))
        ? Number(counts.persisted)
        : 0,
      duplicates: Number.isFinite(Number(counts.duplicates))
        ? Number(counts.duplicates)
        : 0,
    },
    degraded: value.degraded === true,
    accepted: value.accepted === true,
    ...(Number.isInteger(Number(value.runId)) && Number(value.runId) > 0 ? { runId: Number(value.runId) } : {}),
  } as const;
}

export async function reprocessIngestionSource(
  sourceKey: "public" | "instagram"
) {
  let runId: number | undefined;
  try {
    const active = await listIngestionReport(20);
    const running = active.runs.some(
      run => run.status === "running" && run.sourceKey === sourceKey
    );
    if (running) throw new Error("Essa fonte já está em processamento");
    if (sourceKey === "instagram") {
      const { runInstagramAgendaStep } = await import("./agenda-routine");
      // O registro precisa existir antes do ACK. Em ambientes serverless, lançar
      // apenas o worker em background antes de inserir o run pode encerrar o
      // processo após a resposta e perder a auditoria da execução.
      runId = await startIngestionRun({
        routine: "instagram-agenda",
        sourceKey: "instagram",
      });
      if (!runId) {
        return {
          ok: false as const,
          sourceKey,
          routine: "instagram-agenda" as const,
          imported: 0,
          counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 },
          degraded: false,
          error: "Não foi possível registrar a execução manual",
        };
      }
      registerBackgroundTask(
        runInstagramAgendaStep({ runId, trigger: "manual" }).catch(error => {
          console.error("[Manual Instagram] Worker encerrado após registro", {
            runId,
            error: sanitizeReprocessErrorForTest(error),
          });
        }),
        `Instagram ingestion run ${runId}`,
      );
      return normalizeManualReprocessResultForTest({
        ok: true,
        sourceKey: "instagram",
        routine: "instagram-agenda",
        imported: 0,
        counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 },
        degraded: false,
        accepted: true,
        runId,
      });
    }
    runId = await startIngestionRun({ routine: "manual-reprocess", sourceKey });
    const { runPublicAgendaStep } = await import("./agenda-routine");
    const result = await runPublicAgendaStep();
    const pipeline =
      (result as { result?: Record<string, unknown> }).result ?? {};
    const imported = Number(pipeline.imported ?? 0);
    const counts = {
      read: Number(pipeline.read ?? 0),
      filtered: Number(pipeline.filtered ?? 0),
      persisted: Number(pipeline.persisted ?? imported),
      duplicates: Number(pipeline.duplicates ?? 0),
    };
    await finishIngestionRun(runId, {
      status: "succeeded",
      importedCount: imported,
      details: { imported, counts },
      routine: "manual-reprocess",
      sourceKey,
    });
    return normalizeManualReprocessResultForTest({
      ok: true,
      sourceKey: "public",
      routine: "manual-reprocess",
      imported,
      counts,
      degraded: false,
    });
  } catch (error) {
    const safeMessage = sanitizeReprocessErrorForTest(error);
    if (runId)
      await finishIngestionRun(runId, {
        status: "failed",
        failedCount: 1,
        details: { message: safeMessage },
        routine: "manual-reprocess",
        sourceKey,
      });
    return {
      ok: false as const,
      sourceKey,
      routine:
        sourceKey === "instagram"
          ? ("instagram-agenda" as const)
          : ("manual-reprocess" as const),
      imported: 0,
      counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 },
      degraded:
        sourceKey === "instagram" && isGracefullyDegradedMetaFailure(error),
      error: safeMessage,
    };
  }
}

export function buildWeeklyTrendForTest(
  runs: Array<{
    routine: string;
    sourceKey: string | null;
    status: string;
    importedCount: number;
    startedAt: Date;
    details: unknown;
  }>
) {
  return buildWeeklyTrend(runs);
}

export function getPastEventRejectionQualityForTest(
  input: { read: number; rejectedPastEvents: number },
  threshold = getPastEventRejectionThreshold()
) {
  const read = Math.max(0, Number(input.read) || 0);
  const rejectedPastEvents = Math.max(0, Number(input.rejectedPastEvents) || 0);
  const percentage = read === 0 ? 0 : rejectedPastEvents / read;
  return {
    read,
    rejectedPastEvents,
    percentage,
    exceedsThreshold: read > 0 && percentage > threshold,
  };
}

export function isZeroMediaMetaRunForTest(
  run: { routine: string; sourceKey: string | null },
  details: unknown
) {
  return isZeroMediaMetaRun(run, details);
}

export type LiveIngestionLog = {
  id: string;
  runId: string;
  kind: "heartbeat" | "ingestion" | "retry" | "alert";
  timestamp: string;
  label: string;
  status: string;
  sourceKey: string | null;
  message: string | null;
  sandboxRestricted: boolean;
};

function readLogMessage(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return safeReportError(value);
}

export async function listIngestionLogs(limit = 80): Promise<{
  updatedAt: string;
  isLive: boolean;
  logs: LiveIngestionLog[];
}> {
  const safeLimit = Math.min(120, Math.max(10, Math.trunc(limit)));
  const db = await getDb();
  if (!db) {
    return { updatedAt: new Date().toISOString(), isLive: false, logs: [] };
  }

  const runs = await db
    .select({
      id: ingestionRuns.id,
      routine: ingestionRuns.routine,
      sourceKey: ingestionRuns.sourceKey,
      status: ingestionRuns.status,
      startedAt: ingestionRuns.startedAt,
      finishedAt: ingestionRuns.finishedAt,
      details: ingestionRuns.details,
    })
    .from(ingestionRuns)
    .orderBy(desc(ingestionRuns.startedAt))
    .limit(safeLimit);
  const alerts = await db
    .select({
      id: operationalAlerts.id,
      runId: operationalAlerts.runId,
      integration: operationalAlerts.integration,
      title: operationalAlerts.title,
      message: operationalAlerts.message,
      severity: operationalAlerts.severity,
      createdAt: operationalAlerts.createdAt,
    })
    .from(operationalAlerts)
    .orderBy(desc(operationalAlerts.createdAt))
    .limit(Math.min(30, safeLimit));

  const logs: LiveIngestionLog[] = [];
  for (const run of runs) {
    const sourceKey = run.sourceKey ?? run.routine;
    const details = parseDetails(run.details);
    const sandboxRestricted = isSandboxRestrictedDetails(details);
    logs.push({
      id: `run-${run.id}-started`,
      runId: String(run.id),
      kind: "ingestion",
      timestamp: new Date(run.startedAt).toISOString(),
      label: `${run.routine} iniciou`,
      status: run.status,
      sourceKey,
      message: null,
      sandboxRestricted,
    });
    if (run.finishedAt) {
      logs.push({
        id: `run-${run.id}-finished`,
        runId: String(run.id),
        kind: "ingestion",
        timestamp: new Date(run.finishedAt).toISOString(),
        label: `${run.routine} terminou`,
        status: run.status,
        sourceKey,
        message: null,
        sandboxRestricted,
      });
    }


    const root =
      details && typeof details === "object"
        ? (details as Record<string, unknown>)
        : {};
    const retryHistory = Array.isArray(root.retryHistory)
      ? root.retryHistory
      : Array.isArray(root.retriesHistory)
        ? root.retriesHistory
        : [];
    retryHistory.slice(0, 10).forEach((entry, index) => {
      const item =
        entry && typeof entry === "object"
          ? (entry as Record<string, unknown>)
          : {};
      const timestamp =
        typeof item.timestamp === "string"
          ? item.timestamp
          : run.startedAt.toISOString();
      logs.push({
        id: `run-${run.id}-retry-${index}`,
        runId: String(run.id),
        kind: "retry",
        timestamp: new Date(timestamp).toISOString(),
        label: `${run.routine} retry ${Number(item.attempt ?? index + 1) || index + 1}`,
        status: "retry",
        sourceKey,
        message: readLogMessage(item.reason ?? item.error),
        sandboxRestricted: sandboxRestricted || isSandboxRestrictedDetails(item.reason ?? item.error),
      });
    });

    const errors = Array.isArray(root.errors) ? root.errors : [];
    errors.slice(0, 10).forEach((entry, index) => {
      const item =
        entry && typeof entry === "object"
          ? (entry as Record<string, unknown>)
          : {};
      logs.push({
        id: `run-${run.id}-error-${index}`,
        runId: String(run.id),
        kind: "alert",
        timestamp: new Date(run.finishedAt ?? run.startedAt).toISOString(),
        label: `${run.routine} falha de fonte`,
        status: "error",
        sourceKey:
          typeof item.sourceKey === "string" ? item.sourceKey : sourceKey,
        message: readLogMessage(item.message ?? entry),
        sandboxRestricted: sandboxRestricted || isSandboxRestrictedDetails(item.message ?? entry),
      });
    });
  }

  alerts.forEach(alert => {
    logs.push({
      id: `alert-${alert.id}`,
      runId: alert.runId ? String(alert.runId) : "-",
      kind: "alert",
      timestamp: new Date(alert.createdAt).toISOString(),
      label: `${alert.severity}: ${alert.title}`,
      status: alert.severity.toLowerCase(),
      sourceKey: alert.integration,
      message: readLogMessage(alert.message),
      sandboxRestricted: isSandboxRestrictedDetails(alert.message),
    });
  });

  logs.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
  return normalizeReportForTransport({
    updatedAt: new Date().toISOString(),
    isLive: true,
    logs: logs.slice(0, safeLimit),
  });
}
