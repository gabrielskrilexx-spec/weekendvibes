import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, lte, or, sql } from "drizzle-orm";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { Event, IngestionRun, InsertEvent, InsertUser, events, users, appSettings, operationalAlerts, InsertOperationalAlert, OperationalAlert, eventFavorites, eventReminders, locationAliases, LocationAlias, ingestionSources, IngestionSource, ingestionSourceHandleAuditLogs, ingestionSourceActionAuditLogs, geocodingJobs, geocodingAuditLogs, ingestionPayloadCache, IngestionPayloadCache, apifyDailyUsage, rateLimitBuckets, apifyProcessedItems, eventPriceHistory, ingestionRuns, systemHealthTransitions, catalogSnapshots, ingestionLeases, adminMagicLinks, monitoredBrands, MonitoredBrand, pushSubscriptions, pushDispatches, engagementEvents, siteVisits, discoveredEventCandidates } from "../drizzle/schema";
import { extractNeighborhood, geocodingAddressHash, normalizeLocationText } from "./location";
import { ENV } from './_core/env';
import { buildDailyTelemetrySeries, calculateSystemHealthStatus, normalizeObservabilityPeriod, summarizeTelemetryTrend } from "./observability";
import { upsert } from "./pg-upsert";
import { serializePayloadJson } from "./json-contracts";
import type { CircuitState, FailureCategory } from "../shared/domain";
import { TARGET_CITIES, PERSISTED_GENRES, isAllowedCity, isAllowedPersistedGenre } from "../shared/domain";
import { sanitizeEventText } from "../shared/event-text";
import { isVenueCoverAsset, resolveVenueCoverFallback } from "../shared/event-media";
import { selectRelatedEvents } from "../shared/related-events";
import { persistRemoteImage } from "./media-persistence";
import { canonicalVenueSlug, dedupeVenueAliases, normalizeVenueValue, type IndexableVenue } from "../shared/venue-slugs";
import { normalizeDiscoveredSourceUrl, resolveDiscoveredSourceMatch } from "../shared/source-url";
import { getConsecutiveSourceFailureCounts } from "./ingestion-source-report";

let _db: ReturnType<typeof drizzle> | null = null;

export function toSafeIsoDate(value: Date | string | null | undefined) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function throwDatabaseUnavailable(operation = "administrative query"): never {
  console.warn("[Database] unavailable", { operation });
  throw new Error("database_unavailable");
}

export function getDatabaseErrorDiagnostic(error: unknown) {
  const causes = collectDatabaseErrorCauses(error);
  const code = causes.map(value => value.code).find(value => typeof value === "string" && /^[0-9A-Z]{5}$/.test(value));
  if (typeof code === "string") {
    const kind = ({
      "42P01": "relation_missing",
      "42703": "column_missing",
      "22P02": "invalid_parameter",
      "57014": "query_canceled",
      "23505": "unique_violation",
    } as Record<string, string>)[code];
    return `PG:${code}${kind ? `:${kind}` : ""}`;
  }
  const errno = causes.map(value => value.errno).find(value => typeof value === "string" && /^[0-9A-Z_]{2,16}$/.test(value));
  if (typeof errno === "string") return `ERR:${errno}`;
  const message = causes.map(value => typeof value.message === "string" ? value.message : "").join(" ").toLowerCase();
  if (/timeout|timed out|canceling statement/i.test(message)) return "ERR:timeout";
  if (/connection|connect|socket|network/i.test(message)) return "ERR:connection";
  if (/invalid.*date|invalid.*time|date.*parameter/i.test(message)) return "ERR:QUERY:invalid_date_param";
  return "ERR:QUERY";
}

type DatabaseErrorCause = { name?: unknown; code?: unknown; errno?: unknown; message?: unknown; cause?: unknown };

function collectDatabaseErrorCauses(error: unknown): DatabaseErrorCause[] {
  const causes: DatabaseErrorCause[] = [];
  const visited = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object" && !visited.has(current); depth += 1) {
    visited.add(current);
    const value = current as DatabaseErrorCause;
    causes.push(value);
    current = value.cause;
  }
  return causes;
}

function sanitizeDatabaseErrorMessage(value: unknown) {
  return String(value ?? "")
    .replace(/https?:\/\/[^\s]+/gi, "[url redacted]")
    .replace(/(?:password|passwd|pwd|token|secret|api[_-]?key)\s*[=:]\s*[^\s,;]+/gi, "[credential]=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function getDatabaseErrorLogContext(error: unknown) {
  const [root, cause] = collectDatabaseErrorCauses(error);
  return {
    name: typeof root?.name === "string" ? root.name.slice(0, 80) : "Error",
    code: typeof root?.code === "string" ? root.code.slice(0, 32) : null,
    causeCode: typeof cause?.code === "string" ? cause.code.slice(0, 32) : null,
    message: sanitizeDatabaseErrorMessage(root?.message),
    causeMessage: sanitizeDatabaseErrorMessage(cause?.message),
    diagnostic: getDatabaseErrorDiagnostic(error),
  };
}

export function toPostgresDateParameter(value: Date | string | number, name = "date") {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`invalid_${name}_date_parameter`);
  }
  return date;
}

export function isOperationalSchemaError(error: unknown) {
  const diagnostic = getDatabaseErrorDiagnostic(error);
  return diagnostic.startsWith("PG:42P01") || diagnostic.startsWith("PG:42703");
}

const OPERATIONAL_SCHEMA_COLUMNS = {
  ingestionRuns: ["id", "routine", "sourceKey", "status", "importedCount", "failedCount", "duration_ms", "httpStatus", "counts", "details", "startedAt", "finishedAt"],
  operationalAlerts: ["id", "integration", "severity", "alertType", "slaMinutes", "runId", "title", "message", "fingerprint", "isResolved", "createdAt", "updatedAt"],
  ingestionSources: ["id", "sourceKey", "name", "kind", "handle", "url", "isEnabled", "priority", "frequencyMinutes", "p95LatencyThresholdMs", "scheduleTaskUid", "lastAttemptAt", "lastSuccessAt", "lastStatus", "lastMessage", "lastExecutionFeedback", "lastHttpStatus", "lastFailureReason", "circuitState", "circuitFailureCount", "circuitOpenedAt", "circuitNextAttemptAt", "circuitLastError", "consecutive403Count", "last403AlertedAt", "createdAt", "updatedAt"],
} as const;

export async function getOperationalSchemaDiagnostics(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable("operational schema diagnostics");
  const rows = await db.execute(sql`
    select table_name, column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name in ('ingestionRuns', 'operationalAlerts', 'ingestionSources')
    order by table_name, ordinal_position
  `) as unknown as Array<{ table_name: string; column_name: string }>;
  return Object.entries(OPERATIONAL_SCHEMA_COLUMNS).map(([table, expected]) => {
    const present = rows.filter(row => row.table_name === table).map(row => row.column_name);
    const missing = expected.filter(column => !present.includes(column));
    return { table, tableExists: present.length > 0, expected: [...expected], present, missing, compatible: present.length > 0 && missing.length === 0 };
  });
}

export { OPERATIONAL_SCHEMA_COLUMNS };

const OPERATIONAL_SCHEMA_REPAIR_COLUMNS: Record<string, Record<string, string>> = {
  ingestionRuns: {
    routine: 'varchar(64) DEFAULT \'unknown\' NOT NULL', sourceKey: 'varchar(255)', status: 'text DEFAULT \'running\' NOT NULL', importedCount: 'integer DEFAULT 0 NOT NULL', failedCount: 'integer DEFAULT 0 NOT NULL', duration_ms: 'integer', httpStatus: 'integer', counts: 'text', details: 'text', startedAt: 'timestamp DEFAULT now() NOT NULL', finishedAt: 'timestamp',
  },
  operationalAlerts: {
    integration: 'text DEFAULT \'pipeline\' NOT NULL', severity: 'text DEFAULT \'WARNING\' NOT NULL', alertType: 'varchar(80) DEFAULT \'operational\' NOT NULL', slaMinutes: 'integer DEFAULT 1440 NOT NULL', runId: 'varchar(32)', title: 'varchar(180) DEFAULT \'Operational alert\' NOT NULL', message: 'text DEFAULT \'\' NOT NULL', fingerprint: 'varchar(64) DEFAULT md5(random()::text || clock_timestamp()::text) NOT NULL', isResolved: 'integer DEFAULT 0 NOT NULL', createdAt: 'timestamp DEFAULT now() NOT NULL', updatedAt: 'timestamp DEFAULT now() NOT NULL',
  },
  ingestionSources: {
    sourceKey: 'varchar(120) DEFAULT \'unknown\' NOT NULL', name: 'varchar(180) DEFAULT \'Unknown source\' NOT NULL', kind: 'text DEFAULT \'public\' NOT NULL', handle: 'varchar(180)', url: 'varchar(1000) DEFAULT \'\' NOT NULL', isEnabled: 'integer DEFAULT 1 NOT NULL', priority: 'integer DEFAULT 50 NOT NULL', frequencyMinutes: 'integer DEFAULT 10080 NOT NULL', p95LatencyThresholdMs: 'integer DEFAULT 3000 NOT NULL', scheduleTaskUid: 'varchar(65)', lastAttemptAt: 'timestamp', lastSuccessAt: 'timestamp', lastStatus: 'text DEFAULT \'never\' NOT NULL', lastMessage: 'text', lastExecutionFeedback: 'varchar(1000)', lastHttpStatus: 'integer', lastFailureReason: 'varchar(500)', circuitState: 'text DEFAULT \'closed\' NOT NULL', circuitFailureCount: 'integer DEFAULT 0 NOT NULL', circuitOpenedAt: 'timestamp', circuitNextAttemptAt: 'timestamp', circuitLastError: 'text', consecutive403Count: 'integer DEFAULT 0 NOT NULL', last403AlertedAt: 'timestamp', createdAt: 'timestamp DEFAULT now() NOT NULL', updatedAt: 'timestamp DEFAULT now() NOT NULL',
  },
};

export async function ensureOperationalSchemaCompatibility(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable("operational schema compatibility");
  if (typeof (db as { execute?: unknown }).execute !== "function") return [];
  const diagnostics = await getOperationalSchemaDiagnostics(db);
  for (const item of diagnostics) {
    if (item.tableExists && item.missing.length === 0) continue;
    if (!item.tableExists) await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS "${item.table}" ("id" serial PRIMARY KEY)`));
    const present = new Set(item.present);
    for (const column of item.missing) {
      if (column === "id") continue;
      const definition = OPERATIONAL_SCHEMA_REPAIR_COLUMNS[item.table]?.[column];
      if (!definition || present.has(column)) continue;
      await db.execute(sql.raw(`ALTER TABLE "${item.table}" ADD COLUMN IF NOT EXISTS "${column}" ${definition}`));
    }
  }
  return getOperationalSchemaDiagnostics(db);
}

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      const databaseUrl = process.env.DATABASE_URL;
      const databaseProtocol = new URL(databaseUrl).protocol;
      if (databaseProtocol !== "postgres:" && databaseProtocol !== "postgresql:") {
        console.error("[Database] Unsupported DATABASE_URL protocol; expected PostgreSQL", { protocol: databaseProtocol });
        return null;
      }
      const isLocalDatabase = /:\/\/(?:[^@]+@)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(databaseUrl);
      const client = postgres(process.env.DATABASE_URL, {
        max: Number.parseInt(process.env.DB_POOL_MAX ?? "5", 10),
        idle_timeout: 20,
        connect_timeout: 10,
        prepare: false,
        ssl: isLocalDatabase ? false : "require",
      });
      _db = drizzle(client);
    } catch (error) {
      const errorInfo = error && typeof error === "object" ? error as { name?: unknown; code?: unknown } : {};
      const name = typeof errorInfo.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,60}$/.test(errorInfo.name) ? errorInfo.name : "UnknownError";
      const code = typeof errorInfo.code === "string" && /^[A-Z0-9_]{1,40}$/.test(errorInfo.code) ? errorInfo.code : undefined;
      console.warn("[Database] Failed to connect", { name, ...(code ? { code } : {}) });
      _db = null;
    }
  }
  return _db;
}

export async function upsertPushSubscription(input: { userId?: number; endpoint: string; p256dh: string; auth: string }) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  await db.insert(pushSubscriptions).values(input).onConflictDoUpdate({
    target: pushSubscriptions.endpoint,
    set: { p256dh: input.p256dh, auth: input.auth, ...(input.userId ? { userId: input.userId } : {}) },
  });
}

export async function deletePushSubscription(endpoint: string) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  const deleted = await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).returning({ id: pushSubscriptions.id });
  return deleted.length;
}

export async function listPushSubscriptions(userId?: number) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  return db.select({ endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth, userId: pushSubscriptions.userId }).from(pushSubscriptions).where(userId ? eq(pushSubscriptions.userId, userId) : undefined);
}

export async function listUpcomingWeekendEvents(now = new Date()) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  const end = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);
  return db.select({ id: events.id, title: events.title, description: events.description, eventDate: events.eventDate, city: events.city, imageUrl: events.imageUrl, locationName: events.locationName, sourceUrl: events.sourceUrl, sourceType: events.sourceType, category: events.category })
    .from(events)
    .where(and(eq(events.isPublished, 1), eq(events.isArchived, 0), gte(events.eventDate, now), lt(events.eventDate, end)))
    .orderBy(asc(events.eventDate)).limit(20);
}

export const REMINDER_MIN_LEAD_HOURS = 1;
export const REMINDER_MAX_LEAD_HOURS = 38;

export function getDueEventReminderWindow(now = new Date()) {
  return {
    from: new Date(now.getTime() + REMINDER_MIN_LEAD_HOURS * 60 * 60 * 1000),
    to: new Date(now.getTime() + REMINDER_MAX_LEAD_HOURS * 60 * 60 * 1000),
  };
}

export async function listDueEventReminders(now = new Date()) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  const window = getDueEventReminderWindow(now);
  return db.select({ id: eventReminders.id, userId: eventReminders.userId, eventId: eventReminders.eventId, title: events.title, eventDate: events.eventDate, imageUrl: events.imageUrl, locationName: events.locationName, sourceUrl: events.sourceUrl, sourceType: events.sourceType, category: events.category })
    .from(eventReminders).innerJoin(events, eq(events.id, eventReminders.eventId))
    .where(and(eq(eventReminders.isActive, 1), gte(events.eventDate, window.from), lte(events.eventDate, window.to), eq(events.isPublished, 1)))
    .limit(100);
}

export async function deactivateEventReminder(id: number) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  await db.update(eventReminders).set({ isActive: 0, updatedAt: new Date() }).where(eq(eventReminders.id, id));
}

export async function recordPushDispatch(input: { dispatchType: string; title: string; sent: number; failed: number; expired: number; errorMessage?: string | null }) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  await db.insert(pushDispatches).values(input);
}

export async function getPushDiagnostics() {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(pushSubscriptions);
  const [last] = await db.select({ createdAt: pushDispatches.createdAt, sent: pushDispatches.sent, failed: pushDispatches.failed, expired: pushDispatches.expired }).from(pushDispatches).orderBy(desc(pushDispatches.createdAt)).limit(1);
  return { vapidConfigured: Boolean(process.env.VITE_VAPID_PUBLIC_KEY?.trim() && process.env.VAPID_PRIVATE_KEY?.trim() && process.env.VAPID_SUBJECT?.trim()), activeDevices: Number(count ?? 0), lastDispatch: last ? { createdAt: last.createdAt.toISOString(), sent: last.sent, failed: last.failed, expired: last.expired } : null };
}

export async function checkDatabaseHealth(getDbProvider: typeof getDb = getDb) {
  const startedAt = Date.now();
  const db = await getDbProvider();
  if (!db) return { ok: false as const, database: "unavailable" as const, rateLimiter: "unavailable" as const, userPersistence: "unavailable" as const, latencyMs: Date.now() - startedAt };
  try {
    const [row] = await db.execute(sql`
      SELECT
        current_database() AS database_name,
        to_regclass('public."rateLimitBuckets"') AS rate_limit_table,
        to_regclass('public."users"') AS users_table
    `);
    const record = row as { database_name?: string; rate_limit_table?: string | null; users_table?: string | null } | undefined;
    const rateLimiter = record?.rate_limit_table ? "ready" : "unavailable";
    const userPersistence = record?.users_table ? "ready" : "unavailable";
    return { ok: rateLimiter === "ready" && userPersistence === "ready", database: "ready" as const, rateLimiter, userPersistence, latencyMs: Date.now() - startedAt };
  } catch (error) {
    console.warn("[DatabaseHealth] dependency check failed", error instanceof Error ? error.message : "unknown_error");
    return { ok: false as const, database: "degraded" as const, rateLimiter: "unavailable" as const, userPersistence: "unavailable" as const, latencyMs: Date.now() - startedAt };
  }
}

export async function issueAdminMagicLink(openId: string, ttlMs = 5 * 60_000) {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const boundedTtl = Math.max(30_000, Math.min(5 * 60_000, Math.trunc(ttlMs)));
  const expiresAt = new Date(Date.now() + boundedTtl);
  await db.insert(adminMagicLinks).values({ tokenHash, openId, expiresAt });
  return { token, expiresAt };
}

/** Atomically consumes a token; a second request can never receive the openId. */
export async function consumeAdminMagicLink(token: string) {
  const db = await getDb();
  if (!db) return null;
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const rows = await db.execute(sql`
    UPDATE "adminMagicLinks"
    SET "usedAt" = CURRENT_TIMESTAMP
    WHERE "tokenHash" = ${tokenHash}
      AND "usedAt" IS NULL
      AND "expiresAt" > CURRENT_TIMESTAMP
    RETURNING "openId"
  `);
  const row = Array.isArray(rows) ? rows[0] as { openId?: unknown } | undefined : undefined;
  return typeof row?.openId === "string" ? row.openId : null;
}

export async function acquireIngestionLease(lockKey: string, leaseMs = 120_000) {
  const db = await getDb();
  if (!db) return { acquired: false as const, holderId: null };
  const holderId = randomUUID();
  const safeKey = lockKey.trim().slice(0, 160);
  const duration = Math.max(10_000, Math.min(15 * 60_000, Math.trunc(leaseMs)));
  const rows = await db.execute(sql`
    INSERT INTO "ingestionLeases" ("lockKey", "holderId", "leaseUntil", "createdAt", "updatedAt")
    VALUES (${safeKey}, ${holderId}, CURRENT_TIMESTAMP + (${duration} * INTERVAL '1 millisecond'), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("lockKey") DO UPDATE SET "holderId" = ${holderId}, "leaseUntil" = CURRENT_TIMESTAMP + (${duration} * INTERVAL '1 millisecond'), "updatedAt" = CURRENT_TIMESTAMP
    WHERE "ingestionLeases"."leaseUntil" <= CURRENT_TIMESTAMP
    RETURNING "holderId"
  `);
  return { acquired: Array.isArray(rows) && rows.length > 0, holderId };
}

export async function releaseIngestionLease(lockKey: string, holderId: string) {
  const db = await getDb();
  if (!db) return false;
  await db.execute(sql`DELETE FROM "ingestionLeases" WHERE "lockKey" = ${lockKey.trim().slice(0, 160)} AND "holderId" = ${holderId}`);
  return true;
}

export async function claimRateLimitRequest(input: { key: string; windowMs: number }) {
  const db = await getDb();
  if (!db) return null;
  const windowMs = Math.max(1_000, Math.min(input.windowMs, 24 * 60 * 60 * 1000));
  const windowSeconds = Math.ceil(windowMs / 1000);
  const now = new Date();
  const resetAt = new Date(now.getTime() + windowMs);
  const bucketKey = input.key.slice(0, 255);
  try {
    await upsert(db.insert(rateLimitBuckets).values({ bucketKey, requestCount: 1, resetAt }), rateLimitBuckets.bucketKey, {
      requestCount: sql`CASE WHEN ${rateLimitBuckets.resetAt} <= CURRENT_TIMESTAMP THEN 1 ELSE ${rateLimitBuckets.requestCount} + 1 END`,
      resetAt: sql`CASE WHEN ${rateLimitBuckets.resetAt} <= CURRENT_TIMESTAMP THEN CURRENT_TIMESTAMP + (${windowSeconds} * INTERVAL '1 second') ELSE ${rateLimitBuckets.resetAt} END`,
      updatedAt: now,
    });
    const [bucket] = await db.select({ requestCount: rateLimitBuckets.requestCount, resetAt: rateLimitBuckets.resetAt })
      .from(rateLimitBuckets)
      .where(eq(rateLimitBuckets.bucketKey, bucketKey))
      .limit(1);
    return bucket ?? { requestCount: 1, resetAt };
  } catch (error) {
    console.warn("[RateLimit] Persistent bucket unavailable; allowing request until migration is visible", error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function claimApifyProcessedItem(input: { fingerprint: string; providerItemId?: string; routine: string; mediaUrl?: string; actorRunId?: string }) {
  const db = await getDb();
  if (!db) return true;
  const fingerprint = input.fingerprint.slice(0, 64);
  const result = await upsert(db.insert(apifyProcessedItems).values({
    itemFingerprint: fingerprint,
    providerItemId: input.providerItemId?.slice(0, 255),
    routine: input.routine.slice(0, 64),
    mediaUrl: input.mediaUrl?.slice(0, 1000),
    actorRunId: input.actorRunId?.slice(0, 160),
    status: "processing",
  }), apifyProcessedItems.itemFingerprint, { itemFingerprint: sql`${apifyProcessedItems.itemFingerprint}` });
  const affectedRows = Number((result as unknown as { affectedRows?: number }).affectedRows ?? 1);
  return affectedRows > 0;
}

export async function completeApifyProcessedItem(fingerprint: string) {
  const db = await getDb();
  if (!db) return;
  await db.update(apifyProcessedItems).set({ status: "completed", completedAt: new Date() })
    .where(eq(apifyProcessedItems.itemFingerprint, fingerprint.slice(0, 64)));
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }

  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }

  try {
    const values: InsertUser = {
      openId: user.openId,
    };
    const updateSet: Record<string, unknown> = {};

    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];

    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };

    textFields.forEach(assignNullable);

    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = 'admin';
      updateSet.role = 'admin';
    }

    if (!values.lastSignedIn) {
      values.lastSignedIn = new Date();
    }

    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = new Date();
    }

    await upsert(db.insert(users).values(values), users.openId, updateSet);
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);

  return result.length > 0 ? result[0] : undefined;
}

export const ALLOWED_CITIES = TARGET_CITIES;
export const INSTAGRAM_AGENDA_SOURCE_TYPE = "instagram_agenda_weekend" as const;
export const WEEKLY_AGENDA_SOURCE_TYPES = [INSTAGRAM_AGENDA_SOURCE_TYPE, "ingresse"] as const;
export const MUSICAL_CATEGORIES = ["show", "balada", "evento_musical"] as const;
export const MUSICAL_GENRES = PERSISTED_GENRES;

export function isRecentInstagramAgendaEvent(event: Pick<Event, "sourceType" | "isPublished" | "isArchived" | "updatedAt" | "eventDate">, now = new Date(), lookbackDays = 5) {
  const updatedAt = new Date(event.updatedAt);
  const eventDate = new Date(event.eventDate);
  const cutoff = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000;
  return WEEKLY_AGENDA_SOURCE_TYPES.includes(event.sourceType as typeof WEEKLY_AGENDA_SOURCE_TYPES[number]) && event.isPublished === 1 && event.isArchived === 0 && updatedAt.getTime() >= cutoff && updatedAt.getTime() <= now.getTime() && saoPauloDateKey(eventDate) >= saoPauloDateKey(now);
}

export type OperationalIntegration = "meta" | "public" | "ocr" | "openai" | "pipeline";
export type OperationalSeverity = "INFO" | "WARNING" | "CRITICAL";
export function operationalAlertFingerprint(integration: OperationalIntegration, message: string) {
  return createHash("sha256").update(`${integration}:${message.trim()}`).digest("hex");
}

export async function recordOperationalAlert(input: { integration: OperationalIntegration; title: string; message: string; severity?: OperationalSeverity; alertType?: string; slaMinutes?: number; runId?: number | string; dbOverride?: Awaited<ReturnType<typeof getDb>> }) {
  const db = input.dbOverride ?? await getDb();
  if (!db) return undefined;
  const message = input.message.trim().slice(0, 20000);
  const severity = input.severity ?? "WARNING";
  const slaMinutes = Math.min(Math.max(Math.round(input.slaMinutes ?? (severity === "CRITICAL" ? 60 : severity === "WARNING" ? 240 : 1440)), 5), 10080);
  const runId = input.runId === undefined ? null : String(input.runId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || null;
  const values: InsertOperationalAlert = {
    integration: input.integration,
    severity,
    alertType: input.alertType?.trim().slice(0, 80) || "operational",
    slaMinutes,
    runId,
    title: input.title.trim().slice(0, 180),
    message,
    fingerprint: operationalAlertFingerprint(input.integration, message),
    isResolved: 0,
  };
  await upsert(db.insert(operationalAlerts).values(values), operationalAlerts.fingerprint, { severity: values.severity, alertType: values.alertType, slaMinutes: values.slaMinutes, runId: values.runId, title: values.title, message: values.message, isResolved: 0, updatedAt: new Date() });
  return values;
}

export async function listOperationalAlerts(limit = 25, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable();
  const cutoff = toPostgresDateParameter(new Date(Date.now() - 24 * 60 * 60 * 1000), "alerts_cutoff");
  const rows = await db.select({ id: operationalAlerts.id, alertType: operationalAlerts.alertType, severity: operationalAlerts.severity, title: operationalAlerts.title, message: operationalAlerts.message, runId: operationalAlerts.runId, isResolved: operationalAlerts.isResolved, createdAt: operationalAlerts.createdAt, updatedAt: operationalAlerts.updatedAt }).from(operationalAlerts).where(and(eq(operationalAlerts.isResolved, 0), gte(operationalAlerts.createdAt, cutoff))).orderBy(desc(operationalAlerts.createdAt)).limit(Math.min(100, Math.max(1, Math.trunc(limit))));
  return rows.map(row => ({ id: row.id, alertType: row.alertType, severity: row.severity, title: row.title, message: row.message, runId: row.runId ?? null, isResolved: row.isResolved === 1, createdAt: toSafeIsoDate(row.createdAt), updatedAt: toSafeIsoDate(row.updatedAt) }));
}

export async function resolveOperationalAlert(id: number, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  await db.update(operationalAlerts).set({ isResolved: 1, updatedAt: new Date() }).where(eq(operationalAlerts.id, id));
}

export function getApifyDailyRequestLimit() {
  const configured = Number.parseInt(process.env.APIFY_DAILY_REQUEST_LIMIT ?? "", 10);
  return Number.isFinite(configured) ? Math.min(100, Math.max(1, configured)) : 3;
}

const APIFY_DAILY_REQUEST_LIMIT_KEY = "APIFY_DAILY_REQUEST_LIMIT";
const APIFY_INGESTION_KILL_SWITCH_KEY = "APIFY_INGESTION_KILL_SWITCH";
const normalizeApifyDailyRequestLimit = (value: unknown) => {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? Math.min(100, Math.max(1, Math.trunc(parsed))) : getApifyDailyRequestLimit();
};

export type ApifyBudgetBlockedReason = "kill_switch" | "budget_unavailable" | "daily_limit" | "claim_unconfirmed";

export function getApifyBudgetBlockAlert(input: {
  blockedReason?: ApifyBudgetBlockedReason;
  dateKey: string;
  requestCount: number;
  dailyLimit: number;
  units?: number;
}) {
  const units = Math.min(100, Math.max(1, Math.trunc(Number(input.units ?? 1))));
  const requestCount = Math.max(0, Math.trunc(Number(input.requestCount) || 0));
  const dailyLimit = Math.max(1, Math.trunc(Number(input.dailyLimit) || 1));
  const remaining = Math.max(0, dailyLimit - requestCount);
  switch (input.blockedReason) {
    case "kill_switch":
      return { alertType: "apify_kill_switch_active", severity: "CRITICAL" as const, message: "Extração Apify bloqueada pelo kill switch operacional; nenhum dispatch pago foi iniciado." };
    case "budget_unavailable":
      return { alertType: "apify_budget_unavailable", severity: "CRITICAL" as const, message: "Extração Apify bloqueada porque o orçamento persistido não está disponível; nenhum dispatch pago foi iniciado." };
    case "claim_unconfirmed":
      return {
        alertType: "apify_budget_claim_unconfirmed",
        severity: "WARNING" as const,
        message: `Reserva de orçamento Apify não confirmada: uso observado ${requestCount}/${dailyLimit} unidades de perfil; a execução requer ${units}, com saldo observado ${remaining}. O dispatch foi bloqueado por segurança; verifique o ledger.`,
      };
    case "daily_limit":
      return {
        alertType: "apify_daily_limit_reached",
        severity: "CRITICAL" as const,
        message: `Cota diária Apify insuficiente: ${requestCount}/${dailyLimit} unidades de perfil já reservadas; esta execução requer mais ${units}, com saldo ${remaining}. Nenhum dispatch foi iniciado; a cota renova após ${input.dateKey}, à meia-noite de Brasília.`,
      };
    default:
      return {
        alertType: "apify_budget_claim_unconfirmed",
        severity: "WARNING" as const,
        message: `Reserva de orçamento Apify não confirmada: uso observado ${requestCount}/${dailyLimit} unidades de perfil. O dispatch foi bloqueado por segurança; verifique o ledger.`,
      };
  }
}

async function getConfiguredApifyDailyRequestLimit(db: Awaited<ReturnType<typeof getDb>>) {
  if (!db) return getApifyDailyRequestLimit();
  const [setting] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, APIFY_DAILY_REQUEST_LIMIT_KEY)).limit(1);
  return normalizeApifyDailyRequestLimit(setting?.value);
}

export async function isApifyIngestionKillSwitchEnabled(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const envEnabled = /^(1|true|yes|on)$/i.test(process.env.APIFY_INGESTION_KILL_SWITCH?.trim() ?? "");
  if (envEnabled) return true;
  const db = dbOverride ?? await getDb();
  if (!db) return false;
  const [setting] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, APIFY_INGESTION_KILL_SWITCH_KEY)).limit(1);
  return /^(1|true|yes|on)$/i.test(setting?.value?.trim() ?? "");
}

export async function setApifyDailyRequestLimit(value: number) {
  const limit = normalizeApifyDailyRequestLimit(value);
  if (limit !== value) throw new Error("O limite diário deve ser um número inteiro entre 1 e 100.");
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  await upsert(db.insert(appSettings).values({ key: APIFY_DAILY_REQUEST_LIMIT_KEY, value: String(limit) }), appSettings.key, { value: String(limit), updatedAt: new Date() });
  const dateKey = saoPauloDateKey(new Date());
  await db.update(apifyDailyUsage).set({ dailyLimit: limit, updatedAt: new Date() }).where(eq(apifyDailyUsage.dateKey, dateKey));
  return limit;
}

export async function claimApifyDailyRequest(input: { now?: Date; units?: number; allowIsolatedManualRun?: boolean; dbOverride?: Awaited<ReturnType<typeof getDb>> }) {
  const db = input.dbOverride ?? await getDb();
  const dateKey = saoPauloDateKey(input.now);
  const units = Math.min(100, Math.max(1, Math.trunc(input.units ?? 1)));
  const isolatedManualRun = input.allowIsolatedManualRun === true && units === 1;
  const isTestWithoutOverride = process.env.NODE_ENV === "test" && !input.dbOverride;
  if (isTestWithoutOverride) {
    const dailyLimit = await getConfiguredApifyDailyRequestLimit(db);
    return { allowed: true, dateKey, requestCount: 0, dailyLimit, persistence: false, units };
  }
  if (/^(1|true|yes|on)$/i.test(process.env.APIFY_INGESTION_KILL_SWITCH?.trim() ?? "") && !isolatedManualRun) return { allowed: false, dateKey, requestCount: 0, dailyLimit: getApifyDailyRequestLimit(), persistence: Boolean(db), units, blockedReason: "kill_switch" as const };
  const dailyLimit = await getConfiguredApifyDailyRequestLimit(db);
  if (await isApifyIngestionKillSwitchEnabled(db) && !isolatedManualRun) return { allowed: false, dateKey, requestCount: 0, dailyLimit, persistence: Boolean(db), blockedReason: "kill_switch" as const };
  if (!db) return { allowed: false, dateKey, requestCount: 0, dailyLimit, persistence: false, units, blockedReason: "budget_unavailable" as const };
  await upsert(db.insert(apifyDailyUsage).values({ dateKey, requestCount: 0, dailyLimit }), apifyDailyUsage.dateKey, { dailyLimit, updatedAt: new Date() });
  const updatedRows = await db.update(apifyDailyUsage).set({ requestCount: sql`${apifyDailyUsage.requestCount} + ${units}`, updatedAt: new Date() }).where(and(eq(apifyDailyUsage.dateKey, dateKey), sql`${apifyDailyUsage.requestCount} + ${units} <= ${dailyLimit}`)).returning({ dateKey: apifyDailyUsage.dateKey });
  const rows = await db.select({ requestCount: apifyDailyUsage.requestCount, dailyLimit: apifyDailyUsage.dailyLimit }).from(apifyDailyUsage).where(eq(apifyDailyUsage.dateKey, dateKey)).limit(1);
  const row = rows[0] ?? { requestCount: 0, dailyLimit };
  const allowed = updatedRows.length > 0;
  if (!allowed) await db.update(apifyDailyUsage).set({ lastBlockedAt: new Date(), updatedAt: new Date() }).where(eq(apifyDailyUsage.dateKey, dateKey));
  const requestCount = Number(row.requestCount ?? 0);
  const persistedLimit = Number(row.dailyLimit ?? dailyLimit);
  const blockedReason = allowed ? undefined : requestCount + units > persistedLimit ? "daily_limit" as const : "claim_unconfirmed" as const;
  return { allowed, dateKey, requestCount, dailyLimit: persistedLimit, persistence: true, units, blockedReason };
}

export async function getApifyDailyUsageStatus(input: { now?: Date; dbOverride?: Awaited<ReturnType<typeof getDb>> } = {}) {
  const db = input.dbOverride ?? await getDb();
  const now = input.now ?? new Date();
  const dateKey = saoPauloDateKey(now);
  const dailyLimit = await getConfiguredApifyDailyRequestLimit(db);
  const nextReleaseAt = new Date(`${dateKey}T00:00:00-03:00`);
  nextReleaseAt.setUTCDate(nextReleaseAt.getUTCDate() + 1);
  if (!db) {
    return { dateKey, requestCount: 0, dailyLimit, remaining: dailyLimit, isLimitReached: false, nextReleaseAt: nextReleaseAt.toISOString(), persistence: false };
  }
  const rows = await db.select({ requestCount: apifyDailyUsage.requestCount, dailyLimit: apifyDailyUsage.dailyLimit }).from(apifyDailyUsage).where(eq(apifyDailyUsage.dateKey, dateKey)).limit(1);
  const row = rows[0];
  const requestCount = Number(row?.requestCount ?? 0);
  const configuredLimit = Number(row?.dailyLimit ?? dailyLimit);
  return { dateKey, requestCount, dailyLimit: configuredLimit, remaining: Math.max(0, configuredLimit - requestCount), isLimitReached: requestCount >= configuredLimit, nextReleaseAt: nextReleaseAt.toISOString(), persistence: true };
}

export async function resolveAllOperationalAlerts(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const openAlerts = await db.select({ id: operationalAlerts.id }).from(operationalAlerts).where(eq(operationalAlerts.isResolved, 0));
  if (openAlerts.length > 0) {
    await db.update(operationalAlerts).set({ isResolved: 1, updatedAt: new Date() }).where(eq(operationalAlerts.isResolved, 0));
  }
  return { resolvedCount: openAlerts.length };
}

export async function resolveOperationalAlertsBefore(input: { before: Date; alertTypes?: string[]; dbOverride?: Awaited<ReturnType<typeof getDb>> }) {
  const db = input.dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const conditions = [eq(operationalAlerts.isResolved, 0), lt(operationalAlerts.createdAt, input.before)];
  if (input.alertTypes?.length) conditions.push(inArray(operationalAlerts.alertType, input.alertTypes));
  const predicate = and(...conditions);
  const openAlerts = await db.select({ id: operationalAlerts.id }).from(operationalAlerts).where(predicate);
  if (openAlerts.length > 0) await db.update(operationalAlerts).set({ isResolved: 1, updatedAt: new Date() }).where(predicate);
  return { resolvedCount: openAlerts.length, before: input.before.toISOString() };
}

export async function purgeResolvedOperationalAlerts(retentionDays = 30, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const safeDays = Number.isFinite(retentionDays) ? Math.max(30, Math.round(retentionDays)) : 30;
  const cutoff = new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000);
  const expiredAlerts = await db.select({ id: operationalAlerts.id }).from(operationalAlerts).where(and(eq(operationalAlerts.isResolved, 1), lt(operationalAlerts.updatedAt, cutoff)));
  if (expiredAlerts.length > 0) {
    await db.delete(operationalAlerts).where(and(eq(operationalAlerts.isResolved, 1), lt(operationalAlerts.updatedAt, cutoff)));
  }
  return { purgedCount: expiredAlerts.length, cutoff: cutoff.toISOString() };
}

const normalizeAlias = (value: string) => value.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export async function listLocationAliases(dbOverride?: Awaited<ReturnType<typeof getDb>>, failIfUnavailable = true): Promise<LocationAlias[]> {
  const db = dbOverride ?? await getDb();
  if (!db) { if (failIfUnavailable) throwDatabaseUnavailable(); return []; }
  return db.select().from(locationAliases).orderBy(asc(locationAliases.city), asc(locationAliases.canonicalName), asc(locationAliases.alias));
}

export async function listActiveLocationAliasValues(dbOverride?: Awaited<ReturnType<typeof getDb>>): Promise<string[]> {
  const rows = await listLocationAliases(dbOverride);
  return rows.filter(row => row.isActive === 1).flatMap(row => [row.alias, row.canonicalName]);
}

export type ActiveVenueCatalogItem = {
  slug: string;
  canonicalName: string;
  city: string;
  aliases: string[];
  query: string;
  imageUrl: string;
  description: string;
};

const VENUE_FALLBACK_IMAGE = "/images/venues/venue-placeholder.svg";
const OFFICIAL_VENUE_CATALOG: Array<{
  slug: string;
  canonicalName: string;
  city: string;
  match: string[];
  query: string;
  imageUrl: string;
  description: string;
}> = [
  { slug: "goat", canonicalName: "GOAT", city: "Santos", match: ["goat club", "goat dining club", "goat"], query: "Goat Club", imageUrl: "/venues/goat.webp", description: "Club de música urbana e noites especiais no Centro de Santos." },
  { slug: "curvao-surf-house", canonicalName: "Curvão Surf House", city: "Guarujá", match: ["curvao surf house", "curvao"], query: "Curvão Surf House", imageUrl: "/images/venues/curvao.jpg", description: "Surf house à beira-mar com festas, sunsets e noites de música no Guarujá." },
  { slug: "guaruja-golf-club", canonicalName: "Guarujá Golf Club", city: "Guarujá", match: ["guaruja golf club"], query: "Guarujá Golf Club", imageUrl: "/venues/guaruja-golf-club.webp", description: "Clube cercado de verde para experiências e eventos especiais no Guarujá." },
  { slug: "lucky-scope", canonicalName: "Lucky Scope", city: "Guarujá", match: ["lucky scope", "lucky scope diamond club", "nosso after", "walter belian"], query: "Lucky Scope", imageUrl: "/images/venues/lucky-scope.jpg", description: "Casa de festas e afters na Praça Dr. Walter Belian, Jardim Guaiúba, Guarujá, associada à programação do Nosso After." },
  { slug: "praio", canonicalName: "Praiô", city: "Guarujá", match: ["praio", "praiô", "praio lounge bar", "praio guaruja", "miguel estefno 2661"], query: "Praiô Guarujá", imageUrl: "/images/venues/praio.jpg", description: "Lounge bar na Av. Miguel Estefno, 2661, Enseada, Guarujá." },
  { slug: "praia-verde-beach-club", canonicalName: "Praia Verde Beach Club", city: "Guarujá", match: ["praia verde", "praia verde beach club", "praia verde beach club guaruja", "marechal deodoro da fonseca"], query: "Praia Verde Beach Club Guarujá", imageUrl: "/images/venues/praia-verde-beach-club.jpg", description: "Restaurante, bar e beach tennis em Pitangueiras, na Av. Marechal Deodoro da Fonseca, Guarujá." },
  { slug: "boteco-almare", canonicalName: "Boteco Al Mare", city: "Guarujá", match: ["boteco al mare", "boteco almare"], query: "Boteco Al Mare", imageUrl: "/venues/almare.webp", description: "Boteco de música e festas na Rua Atílio Gelsomini, em Guarujá." },
  { slug: "flamingos", canonicalName: "Flamingos", city: "Guarujá", match: ["flamingos", "flamingo"], query: "Flamingos", imageUrl: "/venues/flamingos.webp", description: "Bar e restaurante com atmosfera vibrante no Guarujá." },
  { slug: "vallum-garden", canonicalName: "Vallum Garden", city: "Santos", match: ["vallum garden", "complexo vallum garden"], query: "Vallum Garden", imageUrl: "/venues/vallum-garden.webp", description: "Espaço de eventos e festas no Centro Histórico de Santos." },
  { slug: "blue-med-convention-center", canonicalName: "Blue Med Convention Center", city: "Santos", match: ["blue med convention center", "santos convention center", "mendes convention center"], query: "Santos Convention Center", imageUrl: "/venues/bluemed.webp", description: "Shows, espetáculos e grandes encontros na Ponta da Praia." },
  { slug: "parque-valongo", canonicalName: "Parque Valongo", city: "Santos", match: ["parque valongo"], query: "Parque Valongo", imageUrl: "/venues/parquevalongo.webp", description: "Polo aberto para música, cultura e experiências à beira do cais." },
  { slug: "casa-412", canonicalName: "Casa 412", city: "Santos", match: ["casa 412", "casa412"], query: "Casa 412", imageUrl: "/venues/casa412.webp", description: "Espaço amplo e climatizado no centro histórico/Vila Nova, palco de festas e Jamboo Sessions." },
  { slug: "laroc-club", canonicalName: "Laroc Club", city: "Guarujá", match: ["laroc club", "laroc club guaruja", "laroc"], query: "Laroc Club Guarujá", imageUrl: "/venues/laroc.webp", description: "Sunset e beach club de música eletrônica à beira-mar." },
  { slug: "o-beco", canonicalName: "O Beco", city: "Santos", match: ["o beco", "o bēco"], query: "O Beco", imageUrl: "/venues/obeco.webp", description: "Bar e espaço de festas com programação urbana em Santos." },
  { slug: "dolores-restaurante-e-bar", canonicalName: "Dolores Restaurante e Bar", city: "Guarujá", match: ["dolores restaurante e bar", "dolores bar e restaurante", "dolores"], query: "Dolores Restaurante e Bar", imageUrl: "/venues/dolores.webp", description: "Restaurante e bar com atmosfera descontraída para bons encontros." },
  { slug: "projac-bar", canonicalName: "Projac Bar", city: "Guarujá", match: ["projac bar", "projac"], query: "Projac Bar", imageUrl: "/venues/projac.webp", description: "Bar e palco para noites de música e experiências na Baixada." },
  { slug: "meu-lugar", canonicalName: "Meu Lugar", city: "Santos", match: ["meu lugar"], query: "Meu Lugar", imageUrl: "/images/venues/meu-lugar.jpg", description: "Espaço acolhedor para encontros, música e programação noturna." },
  { slug: "moby-dick", canonicalName: "Moby Dick", city: "Santos", match: ["moby dick"], query: "Moby Dick", imageUrl: "/venues/mobydick.webp", description: "Casa tradicional de shows e noites especiais em Santos." },
  { slug: "arena-club", canonicalName: "Arena Club", city: "Santos", match: ["arena club", "arena bar club"], query: "Arena Club Santos", imageUrl: "/venues/arena-club.webp", description: "Casa de shows, rock, reggae e música alternativa na Vila Mathias." },
  { slug: "yellow-house", canonicalName: "Yellow House", city: "Santos", match: ["yellow house"], query: "Yellow House Santos", imageUrl: "/images/venues/yellow-house.jpg", description: "Casa de shows e música urbana na Rua do Comércio, no Centro de Santos." },
  { slug: "arena-jequitimar", canonicalName: "Arena Jequitimar", city: "Guarujá", match: ["arena jequitimar"], query: "Arena Jequitimar Guarujá", imageUrl: VENUE_FALLBACK_IMAGE, description: "Espaço de eventos no Guarujá para shows, festas e experiências especiais." },
  { slug: "casa-grande-hotel-resort", canonicalName: "Casa Grande Hotel Resort", city: "Guarujá", match: ["casa grande hotel", "casa grande hotel resort"], query: "Casa Grande Hotel Resort Guarujá", imageUrl: VENUE_FALLBACK_IMAGE, description: "Hotel e espaço de eventos tradicional da Enseada, no Guarujá." },
  { slug: "arcos-do-valongo", canonicalName: "Arcos do Valongo", city: "Santos", match: ["arcos do valongo"], query: "Arcos do Valongo Santos", imageUrl: VENUE_FALLBACK_IMAGE, description: "Espaço histórico no Centro de Santos para música, cultura e eventos." },
  { slug: "ativa-house", canonicalName: "Ativa House", city: "Santos", match: ["ativa house"], query: "Ativa House Santos", imageUrl: VENUE_FALLBACK_IMAGE, description: "Casa de eventos e música urbana em Santos." },
  { slug: "osuco", canonicalName: "Osuco", city: "Santos", match: ["osuco"], query: "Osuco Santos", imageUrl: VENUE_FALLBACK_IMAGE, description: "Espaço cultural e de eventos em Santos." },
  { slug: "verilonguinho", canonicalName: "Verilonguinho", city: "Santos", match: ["verilonguinho"], query: "Verilonguinho Santos", imageUrl: VENUE_FALLBACK_IMAGE, description: "Espaço de eventos e programação musical em Santos." },
] as const;

export async function listActiveVenueCatalog(dbOverride?: Awaited<ReturnType<typeof getDb>>): Promise<ActiveVenueCatalogItem[]> {
  const rows = (await listLocationAliases(dbOverride)).filter(row => row.isActive === 1);
  return OFFICIAL_VENUE_CATALOG.flatMap(config => {
    const matched = rows.filter(row => config.match.includes(normalizeAlias(row.alias)) || config.match.includes(normalizeAlias(row.canonicalName)));
    if (matched.length === 0) return [];
    const aliases = dedupeVenueAliases(matched.flatMap(row => [row.alias, row.canonicalName]));
    return [{ slug: config.slug, canonicalName: config.canonicalName, city: config.city, aliases, query: config.query, imageUrl: config.imageUrl, description: config.description }];
  });
}

export type VenuePageData = IndexableVenue & { neighborhood: string | null; events: Event[] };
function venueCatalogForPages(): IndexableVenue[] {
  return OFFICIAL_VENUE_CATALOG.map(config => ({ slug: config.slug, canonicalName: config.canonicalName, city: config.city as "Santos" | "Guarujá", aliases: dedupeVenueAliases(config.match), imageUrl: config.imageUrl, description: config.description }));
}
function eventMatchesVenue(event: Pick<Event, "title" | "locationName" | "address" | "formattedAddress" | "neighborhood" | "city">, venue: IndexableVenue) {
  const haystack = normalizeVenueValue([event.title, event.locationName, event.address, event.formattedAddress, event.neighborhood, event.city].filter(Boolean).join(" "));
  return venue.city === event.city && [venue.canonicalName, ...venue.aliases].some(alias => haystack.includes(normalizeVenueValue(alias)));
}
export async function getVenuePageData(slug: string, dbOverride?: Awaited<ReturnType<typeof getDb>>): Promise<VenuePageData | undefined> {
  const canonical = canonicalVenueSlug(slug);
  const venue = venueCatalogForPages().find(item => item.slug === canonical || item.aliases.some(alias => canonicalVenueSlug(alias) === canonical));
  if (!venue) return undefined;
  const db = dbOverride ?? await getDb();
  const upcoming = db ? await db.select().from(events).where(and(eq(events.isPublished, 1), eq(events.isArchived, 0), gte(events.eventDate, new Date()), eq(events.city, venue.city))).orderBy(asc(events.eventDate)) : [];
  return { ...venue, neighborhood: null, events: upcoming.filter(event => eventMatchesVenue(event, venue)) };
}
export function listIndexableVenueCatalogForTest() { return venueCatalogForPages(); }
export const DEFAULT_MONITORED_BRANDS = [
  { slug: "plants-santos", name: "Plants", cities: ["Santos", "Guarujá"], platforms: ["Instagram", "Gandaya"], matchTerms: ["Plants", "plantssantos", "@plantssantos"] },
  { slug: "ape-22", name: "APÊ 22", cities: ["Santos", "Guarujá"], platforms: ["Instagram", "WeTicket"], matchTerms: ["APÊ 22", "APE 22", "APÊ22", "APE22", "ape22afesta", "@ape22afesta"] },
];

async function ensureDefaultMonitoredBrands(db: Awaited<ReturnType<typeof getDb>>) {
  if (!db) return;
  for (const brand of DEFAULT_MONITORED_BRANDS) {
    await upsert(db.insert(monitoredBrands).values(brand), monitoredBrands.slug, { name: brand.name, cities: brand.cities, platforms: brand.platforms, matchTerms: brand.matchTerms, isActive: 1, updatedAt: new Date() });
  }
}

export async function listActiveMonitoredBrands(dbOverride?: Awaited<ReturnType<typeof getDb>>): Promise<MonitoredBrand[]> {
  const db = dbOverride ?? await getDb();
  if (!db) return [];
  await ensureDefaultMonitoredBrands(db);
  return db.select().from(monitoredBrands).where(eq(monitoredBrands.isActive, 1)).orderBy(asc(monitoredBrands.name));
}

export async function createLocationAlias(input: { alias: string; canonicalName: string; city: "Santos" | "Guarujá" }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const alias = normalizeAlias(input.alias);
  const canonicalName = input.canonicalName.trim().slice(0, 180);
  if (alias.length < 2 || canonicalName.length < 2) throw new Error("Alias e local oficial são obrigatórios");
  await db.insert(locationAliases).values({ alias, canonicalName, city: input.city, isActive: 1 });
  return listLocationAliases(db);
}

export async function updateLocationAlias(id: number, input: { alias: string; canonicalName: string; city: "Santos" | "Guarujá"; isActive: boolean }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const alias = normalizeAlias(input.alias);
  await db.update(locationAliases).set({ alias, canonicalName: input.canonicalName.trim().slice(0, 180), city: input.city, isActive: input.isActive ? 1 : 0, updatedAt: new Date() }).where(eq(locationAliases.id, id));
  return listLocationAliases(db);
}

export async function deleteLocationAlias(id: number, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  await db.delete(locationAliases).where(eq(locationAliases.id, id));
}

export const DEFAULT_INGESTION_SOURCES = [
  { sourceKey: "instagram:ape22afesta", name: "APÊ 22", kind: "instagram" as const, handle: "ape22afesta", url: "https://www.instagram.com/ape22afesta/" },
  { sourceKey: "instagram:mobydicksantos", name: "Moby House", kind: "instagram" as const, handle: "mobydicksantos", url: "https://www.instagram.com/mobydicksantos/" },
  { sourceKey: "instagram:projac.bar", name: "Projac Bar", kind: "instagram" as const, handle: "projac.bar", url: "https://www.instagram.com/projac.bar/" },
  { sourceKey: "instagram:meulugar.bar", name: "Meu Lugar Bar e Entretenimento", kind: "instagram" as const, handle: "meulugar.bar", url: "https://www.instagram.com/meulugar.bar/" },
  { sourceKey: "instagram:nossoafterguaruja", name: "Nosso After", kind: "instagram" as const, handle: "nossoafterguaruja", url: "https://www.instagram.com/nossoafterguaruja/" },
  { sourceKey: "instagram:curvaosurfhouse", name: "Curvão Surf House", kind: "instagram" as const, handle: "curvaosurfhouse", url: "https://www.instagram.com/curvaosurfhouse/" },
  { sourceKey: "instagram:flamingomusicbar", name: "Flamingo Bar", kind: "instagram" as const, handle: "flamingomusicbar", url: "https://www.instagram.com/flamingomusicbar/" },
  { sourceKey: "instagram:rocketseaclub", name: "Rocket Sea Club", kind: "instagram" as const, handle: "rocketseaclub", url: "https://www.instagram.com/rocketseaclub/" },
  { sourceKey: "instagram:ativahouse", name: "Ativa House", kind: "instagram" as const, handle: "ativahouse", url: "https://www.instagram.com/ativahouse/" },
  { sourceKey: "instagram:casa412santos", name: "Casa 412", kind: "instagram" as const, handle: "casa412santos", url: "https://www.instagram.com/casa412santos/" },
  { sourceKey: "instagram:mimadafesta", name: "Mimada Festa", kind: "instagram" as const, handle: "mimadafesta", url: "https://www.instagram.com/mimadafesta/", isEnabled: 0 as const },
  { sourceKey: "instagram:verilonguinho", name: "Verilonguinho", kind: "instagram" as const, handle: "verilonguinho", url: "https://www.instagram.com/verilonguinho/?hl=pt" },
  { sourceKey: "instagram:goatclubsantos", name: "Goat Club", kind: "instagram" as const, handle: "goatclubsantos", url: "https://www.instagram.com/goatclubsantos/" },
  { sourceKey: "instagram:praioguaruja", name: "Praiô", kind: "instagram" as const, handle: "praioguaruja", url: "https://www.instagram.com/praioguaruja/" },
  { sourceKey: "instagram:plantssantos", name: "Plants", kind: "instagram" as const, handle: "plantssantos", url: "https://www.instagram.com/plantssantos/" },
  { sourceKey: "instagram:botecoalmare", name: "Boteco Almare", kind: "instagram" as const, handle: "botecoalmare", url: "https://www.instagram.com/botecoalmare/" },
  { sourceKey: "instagram:doloresbarerestaurante", name: "Dolores Restaurante e Bar", kind: "instagram" as const, handle: "doloresbarerestaurante", url: "https://www.instagram.com/doloresbarerestaurante/?hl=pt", isEnabled: 0 as const },
  { sourceKey: "public:articket", name: "ArTicket", kind: "public" as const, handle: null, url: "https://articket.com.br/" },
  { sourceKey: "public:blackpass", name: "Black Pass", kind: "public" as const, handle: null, url: "https://blackpass.com.br/" },
  { sourceKey: "public:mringressos", name: "Mr Ingressos", kind: "public" as const, handle: null, url: "https://mringressos.com.br/" },
  { sourceKey: "public:blacktag", name: "Blacktag", kind: "public" as const, handle: null, url: "https://blacktag.com.br/" },
  { sourceKey: "public:zig", name: "Zig Tickets", kind: "public" as const, handle: null, url: "https://zig.tickets/" },
  { sourceKey: "public:ingresse", name: "Ingresse", kind: "public" as const, handle: null, url: "https://www.ingresse.com/" },
  { sourceKey: "public:sympla", name: "Sympla", kind: "public" as const, handle: null, url: "https://www.sympla.com.br/eventos?city=santos-sp" },
  { sourceKey: "public:weticket", name: "WeTicket", kind: "public" as const, handle: null, url: "https://www.weticket.com.br/" },
  { sourceKey: "public:gandaya", name: "Gandaya", kind: "public" as const, handle: null, url: "https://gandaya.dance/" },
  { sourceKey: "public:raentretenimento", name: "RA Entretenimento — editorial", kind: "public" as const, handle: null, url: "https://raentretenimento.com/eventos/ingressos-desconto-arena-verao-guaruja/", isEnabled: 0 as const, frequencyMinutes: 10080, p95LatencyThresholdMs: 20_000 },
];

async function ensureDefaultIngestionSources(db: Awaited<ReturnType<typeof getDb>>) {
  if (!db) return;
  for (const source of DEFAULT_INGESTION_SOURCES) {
    const values = source.kind === "instagram" ? { ...source, p95LatencyThresholdMs: 20_000 } : source;
    await upsert(db.insert(ingestionSources).values(values), ingestionSources.sourceKey, { name: source.name, url: source.url, handle: source.handle });
  }
}

export async function listIngestionSources(dbOverride?: Awaited<ReturnType<typeof getDb>>, failIfUnavailable = true): Promise<IngestionSource[]> {
  const db = dbOverride ?? await getDb();
  if (!db) { if (failIfUnavailable) throwDatabaseUnavailable(); return []; }
  await ensureDefaultIngestionSources(db);
  return db.select().from(ingestionSources).orderBy(asc(ingestionSources.kind), asc(ingestionSources.priority), asc(ingestionSources.name));
}

export type IngestionSourceFailureCategory = Extract<FailureCategory, "waf" | "meta110" | "network">;
export type IngestionSourceListFilters = { openOnly?: boolean; failureCategory?: IngestionSourceFailureCategory; since?: Date };

export function classifyIngestionSourceFailure(source: Pick<IngestionSource, "lastMessage" | "lastFailureReason" | "lastHttpStatus">): IngestionSourceFailureCategory | null {
  const text = `${source.lastMessage ?? ""} ${source.lastFailureReason ?? ""}`.toLowerCase();
  if (source.lastHttpStatus === 403 || /blocked_by_platform|waf|cloudflare|akamai|bloqueado/.test(text)) return "waf";
  if (/code 110|invalid user id|id inválido|desconectado da meta/.test(text)) return "meta110";
  if (/timeout|timed out|network|rede|econn|socket|fetch failed/.test(text) || source.lastHttpStatus === 408 || source.lastHttpStatus === 504) return "network";
  return null;
}

export async function listFilteredIngestionSources(filters: IngestionSourceListFilters = {}, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const rows = await listIngestionSources(dbOverride, true);
  return rows.filter(source => (!filters.openOnly || source.circuitState === "open") && (!filters.failureCategory || classifyIngestionSourceFailure(source) === filters.failureCategory) && (!filters.since || (source.lastAttemptAt ? new Date(source.lastAttemptAt).getTime() >= filters.since.getTime() : false)));
}

export async function getIngestionSourceSummary(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable();
  if (db && typeof (db as unknown as { execute?: unknown }).execute === "function") {
    const result = await db.execute(sql`
      SELECT count(*) FILTER (WHERE "isEnabled" = 1)::int AS active_total,
        count(*) FILTER (WHERE "circuitState" = 'open')::int AS open_total,
        count(*) FILTER (WHERE "lastHttpStatus" = 403 OR lower(coalesce("lastMessage", '') || ' ' || coalesce("lastFailureReason", '')) ~ 'blocked_by_platform|waf|cloudflare|akamai|bloqueado')::int AS waf_total,
        count(*) FILTER (WHERE lower(coalesce("lastMessage", '') || ' ' || coalesce("lastFailureReason", '')) ~ 'code[[:space:]]*110|invalid user id|id inválido|desconectado da meta')::int AS meta110_total,
        count(*) FILTER (WHERE "lastHttpStatus" IN (408, 504) OR lower(coalesce("lastMessage", '') || ' ' || coalesce("lastFailureReason", '')) ~ 'timeout|timed out|network|rede|econn|socket|fetch failed')::int AS network_total
      FROM "ingestionSources"
    `);
    const row = (result as unknown as Array<Record<string, unknown>>)[0] ?? {};
    return { active: Number(row.active_total ?? 0), open: Number(row.open_total ?? 0), waf: Number(row.waf_total ?? 0), meta110: Number(row.meta110_total ?? 0), network: Number(row.network_total ?? 0) };
  }
  const rows = await listIngestionSources(db);
  return {
    active: rows.filter(source => source.isEnabled === 1).length,
    open: rows.filter(source => source.circuitState === "open").length,
    waf: rows.filter(source => classifyIngestionSourceFailure(source) === "waf").length,
    meta110: rows.filter(source => classifyIngestionSourceFailure(source) === "meta110").length,
    network: rows.filter(source => classifyIngestionSourceFailure(source) === "network").length,
  };
}

export async function getConsolidatedIngestionSourceReport(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const rows = await listIngestionSources(dbOverride);
  return {
    generatedAt: new Date().toISOString(),
    totalSources: rows.length,
    activeSources: rows.filter(source => source.isEnabled === 1).length,
    pausedSources: rows.filter(source => source.circuitState === "open" || source.isEnabled !== 1).length,
    sources: rows.map(source => ({
      sourceKey: source.sourceKey,
      name: source.name,
      kind: source.kind,
      handle: source.handle,
      url: source.url,
      isEnabled: source.isEnabled === 1,
      lastStatus: source.lastStatus,
      lastAttemptAt: source.lastAttemptAt,
      lastSuccessAt: source.lastSuccessAt,
      lastFailureReason: source.lastFailureReason,
      lastHttpStatus: source.lastHttpStatus,
      circuitState: source.circuitState,
      circuitFailureCount: source.circuitFailureCount,
      circuitNextAttemptAt: source.circuitNextAttemptAt,
      consecutive403Count: source.consecutive403Count,
    })),
  };
}

export async function createCatalogSnapshot(report?: Awaited<ReturnType<typeof getConsolidatedIngestionSourceReport>>, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable("create catalog snapshot");
  const payload = report ?? await getConsolidatedIngestionSourceReport(db);
  const payloadJson = serializePayloadJson(payload);
  const snapshotHash = createHash("sha256").update(payloadJson).digest("hex");
  const generatedAt = new Date(payload.generatedAt);
  const [inserted] = await db.insert(catalogSnapshots).values({ snapshotHash, generatedAt, sourceCount: payload.totalSources, payloadJson }).returning({ id: catalogSnapshots.id });
  return { id: Number(inserted?.id ?? 0), snapshotHash, generatedAt: generatedAt.toISOString(), sourceCount: payload.totalSources };
}

export async function listCatalogSnapshots(limit = 20, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable("list catalog snapshots");
  return db.select({ id: catalogSnapshots.id, snapshotHash: catalogSnapshots.snapshotHash, generatedAt: catalogSnapshots.generatedAt, sourceCount: catalogSnapshots.sourceCount, createdAt: catalogSnapshots.createdAt }).from(catalogSnapshots).orderBy(desc(catalogSnapshots.createdAt)).limit(Math.min(Math.max(Math.trunc(limit), 1), 100));
}

export function catalogSnapshotRetentionCutoff(days = 30, now = new Date()) {
  const safeDays = Math.min(Math.max(Math.trunc(days), 1), 3650);
  return new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000);
}

export async function deleteCatalogSnapshotsOlderThan(days = 30, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable("delete catalog snapshots");
  const result = await db.delete(catalogSnapshots).where(lt(catalogSnapshots.createdAt, catalogSnapshotRetentionCutoff(days, now)));
  return Number((result as { affectedRows?: number }).affectedRows ?? 0);
}

export function ingestionRetentionCutoff(days = 30, now = new Date()) {
  const safeDays = Math.min(Math.max(Math.trunc(days), 1), 3650);
  return new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000);
}

function deletedRowCount(result: unknown) {
  const value = result as { count?: number; affectedRows?: number };
  return Number(value.count ?? value.affectedRows ?? 0);
}

export async function deleteExpiredIngestionRecords(days = 30, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return { ingestionRuns: 0, actionAuditLogs: 0, handleAuditLogs: 0, healthTransitions: 0, total: 0 };
  const cutoff = ingestionRetentionCutoff(days, now);
  const [runs, actions, handles, transitions] = await Promise.all([
    db.delete(ingestionRuns).where(lt(ingestionRuns.startedAt, cutoff)),
    db.delete(ingestionSourceActionAuditLogs).where(lt(ingestionSourceActionAuditLogs.actedAt, cutoff)),
    db.delete(ingestionSourceHandleAuditLogs).where(lt(ingestionSourceHandleAuditLogs.changedAt, cutoff)),
    db.delete(systemHealthTransitions).where(lt(systemHealthTransitions.observedAt, cutoff)),
  ]);
  const counts = { ingestionRuns: deletedRowCount(runs), actionAuditLogs: deletedRowCount(actions), handleAuditLogs: deletedRowCount(handles), healthTransitions: deletedRowCount(transitions) };
  return { ...counts, total: counts.ingestionRuns + counts.actionAuditLogs + counts.handleAuditLogs + counts.healthTransitions };
}

const CONTINUOUS_PUBLIC_SOURCE_KEYS = [
  "public:articket",
  "public:blackpass",
  "public:blacktag",
  "public:ingresse",
  "public:mringressos",
  "public:sympla",
  "public:ticket360",
  "public:weticket",
  "public:zig",
] as const;

export function isContinuousIngestionSource(source: Pick<IngestionSource, "kind" | "sourceKey">) {
  return source.kind === "instagram" || (CONTINUOUS_PUBLIC_SOURCE_KEYS as readonly string[]).includes(source.sourceKey);
}

export function normalizeExpiredSourceMatchUrl(value: unknown): string | null {
  return normalizeDiscoveredSourceUrl(String(value ?? ""));
}

export function findExpiredSourceKeysForTest(
  sources: ReadonlyArray<Pick<IngestionSource, "sourceKey" | "kind" | "isEnabled" | "url">>,
  expiredEventUrls: ReadonlyArray<string | null | undefined>,
) {
  const expiredUrls = new Set(expiredEventUrls.map(normalizeExpiredSourceMatchUrl).filter((url): url is string => Boolean(url)));
  return Array.from(new Set(sources
    .filter(source => source.kind === "public" && source.isEnabled === 1 && !isContinuousIngestionSource(source))
    .filter(source => {
      const normalizedUrl = normalizeExpiredSourceMatchUrl(source.url);
      return normalizedUrl !== null && expiredUrls.has(normalizedUrl);
    })
    .map(source => source.sourceKey)));
}

export async function deactivateExpiredSources(now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return { deactivatedCount: 0, sourceKeys: [] as string[] };
  const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const [expiredEvents, publicSources] = await Promise.all([
    db.select({ sourceUrl: events.sourceUrl }).from(events).where(and(
      isNotNull(events.sourceUrl),
      lt(sql`COALESCE(${events.endDate}, ${events.eventDate})`, cutoff),
    )),
    db.select({ sourceKey: ingestionSources.sourceKey, kind: ingestionSources.kind, isEnabled: ingestionSources.isEnabled, url: ingestionSources.url })
      .from(ingestionSources)
      .where(and(eq(ingestionSources.kind, "public"), eq(ingestionSources.isEnabled, 1))),
  ]);
  const sourceKeys = findExpiredSourceKeysForTest(publicSources, expiredEvents.map(row => row.sourceUrl));
  if (sourceKeys.length === 0) return { deactivatedCount: 0, sourceKeys };
  await db.update(ingestionSources).set({
    isEnabled: 0,
    lastStatus: "skipped",
    lastMessage: "Fonte de evento único desativada automaticamente após o término do evento.",
    updatedAt: new Date(),
  }).where(inArray(ingestionSources.sourceKey, sourceKeys));
  return { deactivatedCount: sourceKeys.length, sourceKeys };
}

export async function listSystemHealthTransitions(limit = 10, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable();
  return db.select({ id: systemHealthTransitions.id, previousStatus: systemHealthTransitions.previousStatus, nextStatus: systemHealthTransitions.nextStatus, reason: systemHealthTransitions.reason, observedAt: systemHealthTransitions.observedAt }).from(systemHealthTransitions).orderBy(desc(systemHealthTransitions.observedAt)).limit(Math.min(Math.max(Math.trunc(limit), 1), 50));
}

export async function recordSystemHealthTransition(input: { nextStatus: "healthy" | "degraded" | "critical"; reason: string; observedAt?: Date }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return null;
  const [latest] = await db.select({ id: systemHealthTransitions.id, nextStatus: systemHealthTransitions.nextStatus }).from(systemHealthTransitions).orderBy(desc(systemHealthTransitions.observedAt)).limit(1);
  if (latest?.nextStatus === input.nextStatus) return null;
  const previousStatus = latest?.nextStatus ?? null;
  await db.insert(systemHealthTransitions).values({ previousStatus, nextStatus: input.nextStatus, reason: input.reason.slice(0, 500), observedAt: input.observedAt ?? new Date() });
  return { previousStatus, nextStatus: input.nextStatus, reason: input.reason.slice(0, 500), observedAt: input.observedAt ?? new Date() };
}

function countIsolatedUrl503Runs(runs: Array<{ status: string; details: string | null }>) {
  return runs.filter(run => {
    if (run.status !== "partial" || !run.details) return false;
    try {
      const root = JSON.parse(run.details) as Record<string, unknown>;
      const summary = root.automationSummary && typeof root.automationSummary === "object"
        ? root.automationSummary as Record<string, unknown>
        : root;
      const sources = Array.isArray(summary.sources) ? summary.sources : [];
      const reports = sources.filter(source => source && typeof source === "object") as Array<Record<string, unknown>>;
      return reports.length > 0 && reports.every(source => {
        const errors = Array.isArray(source.errors) ? source.errors : [];
        const read = Number(source.read ?? 0);
        return errors.length > 0 && read > errors.length && errors.every(error => {
          if (!error || typeof error !== "object") return false;
          const item = error as Record<string, unknown>;
          return Number(item.status ?? item.httpStatus ?? 0) === 503;
        });
      });
    } catch {
      return false;
    }
  }).length;
}

export async function getExecutiveObservabilityReport(now = new Date(), days = 14, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const safeDays = normalizeObservabilityPeriod(days);
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable("executive observability report");
  const sources = await getIngestionSourceSummary(db);
  if (!db) return { generatedAt: now.toISOString(), periodDays: safeDays, sources, series: buildDailyTelemetrySeries([], now, safeDays), trends: summarizeTelemetryTrend([]), system_health_status: calculateSystemHealthStatus({ openSources: sources.open, activeSources: sources.active, recentRuns: 0, recentFailures: 0 }), healthTransitions: [] };
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - safeDays + 1));
  const series = typeof (db as unknown as { execute?: unknown }).execute === "function"
    ? await buildDailyTelemetrySeriesFromPostgres(db, since, safeDays)
    : buildDailyTelemetrySeries(await db.select({ status: ingestionRuns.status, startedAt: ingestionRuns.startedAt, httpStatus: ingestionRuns.httpStatus, details: ingestionRuns.details, counts: ingestionRuns.counts }).from(ingestionRuns).where(gte(ingestionRuns.startedAt, since)).orderBy(asc(ingestionRuns.startedAt)), now, safeDays);
  const lastDay = series.at(-1);
  const recentRuns = lastDay?.total ?? 0;
  const recentFailures = recentRuns - (lastDay?.succeeded ?? 0);
  const recentRunRows = await db.select({ status: ingestionRuns.status, details: ingestionRuns.details, startedAt: ingestionRuns.startedAt, finishedAt: ingestionRuns.finishedAt })
    .from(ingestionRuns)
    .where(gte(ingestionRuns.startedAt, since));
  const staleCutoff = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  const staleRuns = recentRunRows.filter(run => run.finishedAt == null && run.startedAt < staleCutoff).length;
  const isolatedUrlFailures = countIsolatedUrl503Runs(recentRunRows);
  return { generatedAt: now.toISOString(), periodDays: safeDays, sources, series, trends: summarizeTelemetryTrend(series), system_health_status: calculateSystemHealthStatus({ openSources: sources.open, activeSources: sources.active, recentRuns, recentFailures, allCircuitsClosed: sources.open === 0, staleRuns, isolatedUrlFailures }), healthTransitions: await listSystemHealthTransitions(10, db) };
}

async function buildDailyTelemetrySeriesFromPostgres(db: NonNullable<Awaited<ReturnType<typeof getDb>>>, since: Date, days: number) {
  const result = await db.execute(sql`
    SELECT to_char(date_trunc('day', "startedAt" AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM-DD') AS date,
      count(*)::int AS total,
      count(*) FILTER (WHERE "status" = 'succeeded')::int AS succeeded,
      count(*) FILTER (WHERE "httpStatus" = 403 OR lower(coalesce("details", '') || ' ' || coalesce("counts", '')) ~ 'waf|cloudflare|akamai|bloqueado')::int AS waf,
      count(*) FILTER (WHERE lower(coalesce("details", '') || ' ' || coalesce("counts", '')) ~ 'code[[:space:]]*110|invalid user id|id inválido')::int AS meta110,
      count(*) FILTER (WHERE "httpStatus" IN (408, 504) OR lower(coalesce("details", '') || ' ' || coalesce("counts", '')) ~ 'timeout|timed out|network|rede|econn|socket|fetch failed')::int AS network
    FROM "ingestionRuns"
    WHERE "startedAt" >= ${since.toISOString()}
    GROUP BY 1
    ORDER BY 1
  `);
  const byDate = new Map((result as unknown as Array<Record<string, unknown>>).map(row => [String(row.date), row]));
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(since.getTime() + index * 86_400_000).toISOString().slice(0, 10);
    const row = byDate.get(date);
    const total = Number(row?.total ?? 0);
    const succeeded = Number(row?.succeeded ?? 0);
    return { date, waf: Number(row?.waf ?? 0), meta110: Number(row?.meta110 ?? 0), network: Number(row?.network ?? 0), succeeded, total, successRate: total ? Number(((succeeded / total) * 100).toFixed(1)) : 0 };
  });
}

export async function listEnabledInstagramSources(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const rows = await listIngestionSources(dbOverride, false);
  return rows.filter(source => source.kind === "instagram" && source.isEnabled === 1);
}

export type InstagramSyncStatus = {
  username: string;
  actorRunId: string | null;
  status: IngestionRun["status"];
  providerStatus: string | null;
  startedAt: Date;
  finishedAt: Date | null;
};

export async function listLatestInstagramSyncStatuses(dbOverride?: Awaited<ReturnType<typeof getDb>>): Promise<InstagramSyncStatus[]> {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable();
  const runs = await db.select({ status: ingestionRuns.status, details: ingestionRuns.details, startedAt: ingestionRuns.startedAt, finishedAt: ingestionRuns.finishedAt })
    .from(ingestionRuns)
    .where(eq(ingestionRuns.routine, "instagram-stories-async"))
    .orderBy(desc(ingestionRuns.startedAt))
    .limit(100);
  const latestByUsername = new Map<string, InstagramSyncStatus>();
  for (const run of runs) {
    let details: Record<string, unknown> = {};
    try { details = run.details ? JSON.parse(run.details) as Record<string, unknown> : {}; } catch { continue; }
    const actorRunId = typeof details.actorRunId === "string" ? details.actorRunId : null;
    const providerStatus = typeof details.status === "string" ? details.status : null;
    const usernames = Array.isArray(details.targetUsernames) ? details.targetUsernames.filter((value): value is string => typeof value === "string") : [];
    for (const rawUsername of usernames) {
      const username = rawUsername.trim().replace(/^@+/, "").toLowerCase();
      if (!username || latestByUsername.has(username)) continue;
      latestByUsername.set(username, { username, actorRunId, status: run.status, providerStatus, startedAt: run.startedAt, finishedAt: run.finishedAt });
    }
  }
  return Array.from(latestByUsername.values());
}

export async function createIngestionSource(input: { name: string; kind: "instagram" | "public"; handle?: string | null; url: string }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const normalizedHandle = input.handle?.trim().replace(/^@+/, "").replace(/\/$/, "") || null;
  const seed = normalizedHandle || input.url.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] || input.name;
  const sourceKey = `${input.kind}:${seed.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 100)}`;
  await db.insert(ingestionSources).values({
    sourceKey,
    name: input.name.trim(),
    kind: input.kind,
    handle: normalizedHandle,
    url: input.url.trim(),
    isEnabled: 1,
    priority: 50,
    frequencyMinutes: 10080,
    p95LatencyThresholdMs: input.kind === "public" ? 15_000 : 20_000,
  });
  const [created] = await db.select({ id: ingestionSources.id, sourceKey: ingestionSources.sourceKey }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  if (!created) throw new Error("Source creation failed");
  return { id: created.id, sourceKey: created.sourceKey };
}

export function formatArticketSourceName(url: string) {
  try {
    const slug = new URL(url).pathname.match(/\/e\/[A-Za-z0-9_-]+\/([^/]+)/i)?.[1];
    if (!slug) return "";
    return decodeURIComponent(slug).split(/[-_]+/).filter(Boolean).map(word => `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`).join(" ").slice(0, 180);
  } catch {
    return "";
  }
}

export async function upsertDiscoveredArticketSource(input: { url: string; name?: string }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const url = input.url.trim();
  const eventId = url.match(/\/e\/([A-Za-z0-9_-]+)/i)?.[1];
  const digest = createHash("sha256").update(url).digest("hex").slice(0, 24);
  const sourceKey = `public:articket-${(eventId ?? digest).toLowerCase()}`.slice(0, 120);
  const provisionalName = input.name?.trim() || formatArticketSourceName(url) || `ArTicket — ${eventId ?? "evento descoberto"}`;
  await upsert(db.insert(ingestionSources).values({
    sourceKey,
    name: provisionalName.slice(0, 180),
    kind: "public",
    handle: null,
    url: url.slice(0, 1000),
    isEnabled: 1,
    priority: 50,
    frequencyMinutes: 1440,
    p95LatencyThresholdMs: 30000,
  }), ingestionSources.sourceKey, { url: url.slice(0, 1000), isEnabled: 1, updatedAt: new Date() });
  const [source] = await db.select({ id: ingestionSources.id, sourceKey: ingestionSources.sourceKey }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  if (!source) throw new Error("Discovered Articket source upsert failed");
  return source;
}

export async function updateDiscoveredArticketSourceName(input: { url: string; title: string }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const url = input.url.trim();
  const eventId = url.match(/\/e\/([A-Za-z0-9_-]+)/i)?.[1];
  const digest = createHash("sha256").update(url).digest("hex").slice(0, 24);
  const sourceKey = `public:articket-${(eventId ?? digest).toLowerCase()}`.slice(0, 120);
  const [source] = await db.select({ id: ingestionSources.id, name: ingestionSources.name }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  const title = input.title.trim().slice(0, 180);
  if (!source || !title || !/^ArTicket\s+—/i.test(String(source.name ?? ""))) return { updated: false, sourceKey };
  await db.update(ingestionSources).set({ name: title, updatedAt: new Date() }).where(eq(ingestionSources.sourceKey, sourceKey));
  return { updated: true, sourceKey, name: title };
}

export async function upsertDiscoveredInstagramLinkSource(input: { url: string; username?: string }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const url = normalizeDiscoveredSourceUrl(input.url);
  if (!url) throw new Error("Invalid discovered source URL");

  // Compare against every persisted source, not only Instagram-created rows.
  // This prevents a ticketing source such as public:articket-7402 from being
  // shadowed by a second public:instagram-* record.
  const existingSources = await db.select({ id: ingestionSources.id, sourceKey: ingestionSources.sourceKey, url: ingestionSources.url, kind: ingestionSources.kind }).from(ingestionSources);
  const existing = resolveDiscoveredSourceMatch(existingSources, url);
  if (existing) {
    if (existing.url !== url) {
      await db.update(ingestionSources).set({ url: url.slice(0, 1000), isEnabled: 1, updatedAt: new Date() }).where(eq(ingestionSources.id, existing.id));
    } else {
      await db.update(ingestionSources).set({ isEnabled: 1, updatedAt: new Date() }).where(eq(ingestionSources.id, existing.id));
    }
    return { id: existing.id, sourceKey: existing.sourceKey };
  }

  const digest = createHash("sha256").update(url).digest("hex").slice(0, 24);
  const sourceKey = `public:instagram-${digest}`;
  await upsert(db.insert(ingestionSources).values({
    sourceKey,
    name: `Instagram${input.username ? ` @${input.username.replace(/^@+/, "")}` : ""} — link descoberto`.slice(0, 180),
    kind: "public",
    handle: null,
    url: url.slice(0, 1000),
    isEnabled: 1,
    priority: 60,
    frequencyMinutes: 2880,
    p95LatencyThresholdMs: 30000,
  }), ingestionSources.sourceKey, { url: url.slice(0, 1000), isEnabled: 1, updatedAt: new Date() });
  const [source] = await db.select({ id: ingestionSources.id, sourceKey: ingestionSources.sourceKey }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  if (!source) throw new Error("Instagram discovered source upsert failed");
  return source;
}

export async function updateIngestionSource(id: number, input: { isEnabled: boolean; priority: number; frequencyMinutes: number; p95LatencyThresholdMs?: number; handle?: string | null; changedByOpenId?: string | null }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const priority = Math.min(Math.max(Math.round(input.priority), 1), 1000);
  const frequencyMinutes = Math.min(Math.max(Math.round(input.frequencyMinutes), 60), 525600);
  const handle = input.handle === undefined ? undefined : input.handle?.trim().replace(/^@+/, "").replace(/\/$/, "") || null;
  const [existing] = await db.select({ sourceKey: ingestionSources.sourceKey, handle: ingestionSources.handle, kind: ingestionSources.kind, p95LatencyThresholdMs: ingestionSources.p95LatencyThresholdMs }).from(ingestionSources).where(eq(ingestionSources.id, id)).limit(1);
  const fallbackP95 = existing?.p95LatencyThresholdMs ?? (existing?.kind === "instagram" ? 20_000 : 3_000);
  const p95LatencyThresholdMs = Math.min(Math.max(Math.round(input.p95LatencyThresholdMs ?? fallbackP95), 500), 180000);
  if (existing && handle !== undefined && existing.handle !== handle) {
    await db.insert(ingestionSourceHandleAuditLogs).values({ sourceKey: existing.sourceKey, previousHandle: existing.handle, nextHandle: handle, changedByOpenId: input.changedByOpenId ?? null });
  }
  await db.update(ingestionSources).set({ isEnabled: input.isEnabled ? 1 : 0, priority, frequencyMinutes, p95LatencyThresholdMs, ...(handle === undefined ? {} : { handle }), updatedAt: new Date() }).where(eq(ingestionSources.id, id));
  return listIngestionSources(db);
}

export async function listIngestionSourceHandleAudit(sourceKey: string, limit = 20, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable();
  return db.select({ id: ingestionSourceHandleAuditLogs.id, sourceKey: ingestionSourceHandleAuditLogs.sourceKey, previousHandle: ingestionSourceHandleAuditLogs.previousHandle, nextHandle: ingestionSourceHandleAuditLogs.nextHandle, changedAt: ingestionSourceHandleAuditLogs.changedAt }).from(ingestionSourceHandleAuditLogs).where(eq(ingestionSourceHandleAuditLogs.sourceKey, sourceKey)).orderBy(desc(ingestionSourceHandleAuditLogs.changedAt)).limit(Math.min(Math.max(Math.trunc(limit), 1), 100));
}

export async function listIngestionSourceActionAudit(sourceKey: string, limit = 20, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throwDatabaseUnavailable();
  return db.select({ id: ingestionSourceActionAuditLogs.id, sourceKey: ingestionSourceActionAuditLogs.sourceKey, action: ingestionSourceActionAuditLogs.action, operatorOpenId: ingestionSourceActionAuditLogs.operatorOpenId, details: ingestionSourceActionAuditLogs.details, actedAt: ingestionSourceActionAuditLogs.actedAt }).from(ingestionSourceActionAuditLogs).where(eq(ingestionSourceActionAuditLogs.sourceKey, sourceKey)).orderBy(desc(ingestionSourceActionAuditLogs.actedAt)).limit(Math.min(Math.max(Math.trunc(limit), 1), 100));
}

export type IngestionSourceTimelineItem = {
  id: string;
  sourceKey: string;
  action: "handle_changed" | "reactivated" | "reprocessed";
  actorOpenId: string | null;
  details: string | null;
  occurredAt: Date;
};

export async function listIngestionSourceOperationalTimeline(sourceKey: string, page = 1, pageSize = 10, action?: IngestionSourceTimelineItem["action"], from?: Date, to?: Date, status?: "open" | "closed", dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  const safePageSize = Math.min(Math.max(Math.trunc(pageSize), 5), 500);
  const safePage = Math.max(1, Math.trunc(page));
  if (!db) throwDatabaseUnavailable("list ingestion source operational timeline");
  if (status) {
    const [source] = await db.select({ circuitState: ingestionSources.circuitState }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
    const matchesStatus = status === "open" ? source?.circuitState === "open" : source?.circuitState !== "open";
    if (!matchesStatus) return { items: [], page: safePage, pageSize: safePageSize, total: 0, hasNextPage: false, actionCounts: { all: 0, handle_changed: 0, reactivated: 0, reprocessed: 0 } };
  }
  const combined = sql`
    SELECT concat('handle-', "id"::text) AS "id", "sourceKey", 'handle_changed'::text AS "action",
      "changedByOpenId" AS "actorOpenId", concat(coalesce("previousHandle", 'vazio'), ' → ', coalesce("nextHandle", 'vazio')) AS "details", "changedAt" AS "occurredAt"
    FROM "ingestionSourceHandleAuditLogs"
    WHERE "sourceKey" = ${sourceKey}
    UNION ALL
    SELECT concat('action-', "id"::text) AS "id", "sourceKey", "action"::text AS "action",
      "operatorOpenId" AS "actorOpenId", "details", "actedAt" AS "occurredAt"
    FROM "ingestionSourceActionAuditLogs"
    WHERE "sourceKey" = ${sourceKey}
  `;
  const dateFilters = [
    ...(from ? [sql`"occurredAt" >= ${from}`] : []),
    ...(to ? [sql`"occurredAt" <= ${to}`] : []),
  ];
  const datePredicate = dateFilters.length > 0 ? sql`WHERE ${sql.join(dateFilters, sql` AND `)}` : sql``;
  const filteredFilters = [...dateFilters, ...(action ? [sql`"action" = ${action}`] : [])];
  const filteredPredicate = filteredFilters.length > 0 ? sql`WHERE ${sql.join(filteredFilters, sql` AND `)}` : sql``;
  const offset = (safePage - 1) * safePageSize;
  const [countResult, rowsResult] = await Promise.all([
    db.execute(sql`
      WITH combined AS (${combined})
      SELECT count(*)::int AS "all",
        count(*) FILTER (WHERE "action" = 'handle_changed')::int AS "handle_changed",
        count(*) FILTER (WHERE "action" = 'reactivated')::int AS "reactivated",
        count(*) FILTER (WHERE "action" = 'reprocessed')::int AS "reprocessed"
      FROM combined ${datePredicate}
    `),
    db.execute(sql`
      WITH combined AS (${combined}), filtered AS (
        SELECT * FROM combined ${filteredPredicate}
      )
      SELECT "id", "sourceKey", "action", "actorOpenId", "details", "occurredAt"
      FROM filtered
      ORDER BY "occurredAt" DESC, "id" DESC
      LIMIT ${safePageSize} OFFSET ${offset}
    `),
  ]);
  const countRow = (countResult as unknown as Array<Record<string, unknown>>)[0] ?? {};
  const actionCounts = {
    all: Number(countRow.all ?? 0),
    handle_changed: Number(countRow.handle_changed ?? 0),
    reactivated: Number(countRow.reactivated ?? 0),
    reprocessed: Number(countRow.reprocessed ?? 0),
  };
  const filteredTotal = action ? actionCounts[action] : actionCounts.all;
  const rows = rowsResult as unknown as Array<Record<string, unknown>>;
  return {
    items: rows.map(item => ({ id: String(item.id), sourceKey: String(item.sourceKey), action: String(item.action) as IngestionSourceTimelineItem["action"], actorOpenId: item.actorOpenId == null ? null : String(item.actorOpenId), details: item.details == null ? null : String(item.details), occurredAt: new Date(item.occurredAt as string | Date).toISOString() })),
    page: safePage,
    pageSize: safePageSize,
    total: filteredTotal,
    hasNextPage: offset + safePageSize < filteredTotal,
    actionCounts,
  };
}

export async function recordIngestionSourceAction(input: { sourceKey: string; action: "reprocessed"; operatorOpenId?: string | null; details?: string | null }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return;
  await db.insert(ingestionSourceActionAuditLogs).values({ sourceKey: input.sourceKey.slice(0, 120), action: input.action, operatorOpenId: input.operatorOpenId?.slice(0, 160) ?? null, details: input.details?.slice(0, 500) ?? null });
}

export type { CircuitState } from "../shared/domain";

function circuitCooldownMs() {
  const configuredHours = Number(process.env.INGESTION_CIRCUIT_COOLDOWN_HOURS ?? 18);
  const hours = Number.isFinite(configuredHours) ? Math.min(Math.max(configuredHours, 12), 24) : 18;
  return hours * 60 * 60 * 1000;
}

export async function getCircuitBreakerStatus(sourceKey: string, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return { sourceKey, state: "closed" as const, failureCount: 0, allowed: true, nextAttemptAt: null };
  const [source] = await db.select({ sourceKey: ingestionSources.sourceKey, circuitState: ingestionSources.circuitState, circuitFailureCount: ingestionSources.circuitFailureCount, circuitNextAttemptAt: ingestionSources.circuitNextAttemptAt }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  if (!source) return { sourceKey, state: "closed" as const, failureCount: 0, allowed: true, nextAttemptAt: null };
  if (source.circuitState === "open" && source.circuitNextAttemptAt && new Date(source.circuitNextAttemptAt).getTime() <= now.getTime()) {
    await db.update(ingestionSources).set({ circuitState: "half_open", updatedAt: now }).where(eq(ingestionSources.sourceKey, sourceKey));
    return { sourceKey, state: "half_open" as const, failureCount: source.circuitFailureCount, allowed: true, nextAttemptAt: source.circuitNextAttemptAt };
  }
  return { sourceKey, state: source.circuitState, failureCount: source.circuitFailureCount, allowed: source.circuitState !== "open", nextAttemptAt: source.circuitNextAttemptAt };
}

export async function listCircuitBreakerStatuses(dbOverride?: Awaited<ReturnType<typeof getDb>>, failIfUnavailable = true) {
  const db = dbOverride ?? await getDb();
  if (!db) { if (failIfUnavailable) throwDatabaseUnavailable(); return []; }
  await ensureDefaultIngestionSources(db);
  const [recentRuns, sources] = await Promise.all([
    db.select({ details: ingestionRuns.details }).from(ingestionRuns).orderBy(desc(ingestionRuns.startedAt)).limit(500),
    db.select({ sourceKey: ingestionSources.sourceKey, name: ingestionSources.name, kind: ingestionSources.kind, circuitState: ingestionSources.circuitState, circuitFailureCount: ingestionSources.circuitFailureCount, circuitOpenedAt: ingestionSources.circuitOpenedAt, circuitNextAttemptAt: ingestionSources.circuitNextAttemptAt, circuitLastError: ingestionSources.circuitLastError, lastStatus: ingestionSources.lastStatus, lastMessage: ingestionSources.lastMessage, lastHttpStatus: ingestionSources.lastHttpStatus, lastFailureReason: ingestionSources.lastFailureReason }).from(ingestionSources).orderBy(asc(ingestionSources.kind), asc(ingestionSources.name)),
  ]);
  const failureStreaks = getConsecutiveSourceFailureCounts(recentRuns);
  return sources.map(source => ({
    ...source,
    consecutiveFailureCount: source.lastStatus === "failed" ? Math.max(1, failureStreaks.get(source.sourceKey) ?? 0) : 0,
  }));
}

function circuitFailureThreshold() {
  const configured = Number(process.env.INGESTION_CIRCUIT_BREAKER_FAILURE_THRESHOLD ?? 3);
  return Number.isFinite(configured) ? Math.min(10, Math.max(2, Math.trunc(configured))) : 3;
}

function sanitizedFailureReason(status: number | undefined, message: string) {
  const normalized = message.replace(/(token|secret|key|cookie|authorization)=[^\s&]+/gi, "$1=[redacted]").replace(/\s+/g, " ").trim();
  if (status === 401 || /session|cookie|credential|authentication/i.test(normalized)) return "Falha de Sessão";
  if (status === 403) return "403 - Proibido";
  if (status !== undefined) return `${status} - ${status >= 500 ? "Erro do provedor" : "Falha HTTP"}`;
  return normalized.slice(0, 500) || "Falha de rede";
}

export function resolveIngestionSourceFailureReason(input: { sourceKey: string; status?: number; message: string; platformBlockCooldownMs?: number }) {
  return input.sourceKey.startsWith("public:") && input.status === 403 && input.platformBlockCooldownMs !== undefined
    ? "BLOCKED_BY_PLATFORM"
    : sanitizedFailureReason(input.status, input.message);
}

export async function recordCircuitFailure(sourceKey: string, message: string, status?: number, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>, severe = true, sourceFailurePolicy?: { failureReason: "BLOCKED_BY_PLATFORM"; cooldownMs: number }) {
  const db = dbOverride ?? await getDb();
  if (!db) return { state: "closed" as const, failureCount: 0, openedNow: false, nextAttemptAt: null };
  const [source] = await db.select({ circuitState: ingestionSources.circuitState, circuitFailureCount: ingestionSources.circuitFailureCount }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  if (!source) return { state: "closed" as const, failureCount: 0, openedNow: false, nextAttemptAt: null };
  const blockedByPlatform = status === 403 && sourceFailurePolicy?.failureReason === "BLOCKED_BY_PLATFORM";
  const threshold = circuitFailureThreshold();
  const failureCount = severe ? (source.circuitState === "half_open" ? threshold : source.circuitFailureCount + 1) : 0;
  const shouldOpen = severe && (failureCount >= threshold || blockedByPlatform);
  const nextAttemptAt = shouldOpen ? new Date(now.getTime() + (sourceFailurePolicy?.cooldownMs ?? circuitCooldownMs())) : null;
  const safeMessage = `${status ? `HTTP ${status}: ` : ""}${message}`.replace(/(token|secret|key|cookie|authorization)=[^\s&]+/gi, "$1=[redacted]").slice(0, 1000);
  await db.update(ingestionSources).set({ circuitState: shouldOpen ? "open" : "closed", circuitFailureCount: failureCount, circuitOpenedAt: shouldOpen ? now : null, circuitNextAttemptAt: nextAttemptAt, circuitLastError: safeMessage, lastAttemptAt: now, lastStatus: "failed", lastMessage: safeMessage, lastHttpStatus: status ?? null, lastFailureReason: resolveIngestionSourceFailureReason({ sourceKey, status, message, platformBlockCooldownMs: sourceFailurePolicy?.cooldownMs }), updatedAt: now }).where(eq(ingestionSources.sourceKey, sourceKey));
  return { state: shouldOpen ? "open" as const : "closed" as const, failureCount, openedNow: shouldOpen && source.circuitState !== "open", nextAttemptAt };
}

/** Atomically increments the persisted HTTP 403 streak and claims its alert once. */
export async function recordSource403Failure(sourceKey: string, threshold: number, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return { count: 0, shouldAlert: false } as const;
  await db.update(ingestionSources)
    .set({ consecutive403Count: sql`${ingestionSources.consecutive403Count} + 1`, updatedAt: now })
    .where(eq(ingestionSources.sourceKey, sourceKey));
  const [source] = await db.select({ count: ingestionSources.consecutive403Count, alertedAt: ingestionSources.last403AlertedAt }).from(ingestionSources).where(eq(ingestionSources.sourceKey, sourceKey)).limit(1);
  const count = Number(source?.count ?? 0);
  if (!source || count < threshold || source.alertedAt) return { count, shouldAlert: false } as const;
  const claimed = await db.update(ingestionSources)
    .set({ last403AlertedAt: now, updatedAt: now })
    .where(and(eq(ingestionSources.sourceKey, sourceKey), isNull(ingestionSources.last403AlertedAt), gte(ingestionSources.consecutive403Count, threshold)));
  return { count, shouldAlert: Number((claimed as { affectedRows?: number }).affectedRows ?? 0) > 0 } as const;
}

export async function resetSource403State(sourceKey: string, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return;
  await db.update(ingestionSources).set({ consecutive403Count: 0, last403AlertedAt: null, updatedAt: now }).where(eq(ingestionSources.sourceKey, sourceKey));
}

export async function recordCircuitSuccess(sourceKey: string, now = new Date(), dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return;
  await db.update(ingestionSources).set({ circuitState: "closed", circuitFailureCount: 0, circuitOpenedAt: null, circuitNextAttemptAt: null, circuitLastError: null, lastAttemptAt: now, lastStatus: "succeeded", lastSuccessAt: now, lastHttpStatus: 200, lastFailureReason: null, consecutive403Count: 0, last403AlertedAt: null, updatedAt: now }).where(eq(ingestionSources.sourceKey, sourceKey));
}

export async function reactivateIngestionSourceCircuitBreaker(sourceKey: string, operatorOpenId?: string | null, details?: string, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const now = new Date();
  await db.update(ingestionSources).set({ circuitState: "closed", circuitFailureCount: 0, circuitOpenedAt: null, circuitNextAttemptAt: null, circuitLastError: null, consecutive403Count: 0, last403AlertedAt: null, updatedAt: now }).where(eq(ingestionSources.sourceKey, sourceKey));
  await db.insert(ingestionSourceActionAuditLogs).values({ sourceKey, action: "reactivated", operatorOpenId: operatorOpenId ?? null, details: details?.slice(0, 500) ?? null, actedAt: now });
}

export async function resetActiveIngestionSourceCircuitBreakers(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const activeSources = await db.select({ sourceKey: ingestionSources.sourceKey }).from(ingestionSources).where(eq(ingestionSources.isEnabled, 1));
  if (activeSources.length > 0) {
    await db.update(ingestionSources).set({ circuitState: "closed", circuitFailureCount: 0, circuitOpenedAt: null, circuitNextAttemptAt: null, circuitLastError: null, consecutive403Count: 0, last403AlertedAt: null, updatedAt: new Date() }).where(eq(ingestionSources.isEnabled, 1));
  }
  return { resetCount: activeSources.length, sourceKeys: activeSources.map(source => source.sourceKey) };
}

export async function markIngestionSourceResult(sourceKey: string, result: { status: "succeeded" | "failed" | "skipped"; message?: string; executionFeedback?: string | null }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return;
  const now = new Date();
  await db.update(ingestionSources).set({ lastAttemptAt: now, lastStatus: result.status, lastSuccessAt: result.status === "succeeded" ? now : undefined, lastMessage: result.message?.slice(0, 1000) ?? null, ...(result.executionFeedback !== undefined ? { lastExecutionFeedback: result.executionFeedback?.slice(0, 1000) ?? null } : {}), updatedAt: now }).where(eq(ingestionSources.sourceKey, sourceKey));
}

export async function recordIngestionSourceReportSummary(sourceKey: string, message: string, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return;
  const now = new Date();
  const isPartial = /^Coleta parcial:/i.test(message);
  await db.update(ingestionSources)
    .set({
      lastAttemptAt: now,
      lastStatus: isPartial ? "failed" : "succeeded",
      ...(isPartial ? {} : { lastSuccessAt: now }),
      lastHttpStatus: isPartial ? null : 200,
      lastMessage: message.slice(0, 1000),
      updatedAt: now,
    })
    .where(eq(ingestionSources.sourceKey, sourceKey));
}

export async function getIngestionPayloadCache(cacheKey: string, dbOverride?: Awaited<ReturnType<typeof getDb>>): Promise<IngestionPayloadCache | undefined> {
  const db = dbOverride ?? await getDb();
  if (!db) return undefined;
  const [row] = await db.select().from(ingestionPayloadCache).where(eq(ingestionPayloadCache.cacheKey, cacheKey)).limit(1);
  return row;
}

export async function saveIngestionPayloadCache(input: { cacheKey: string; sourceKey: string; sourceUrl: string; payload: unknown; latitude?: string; longitude?: string }, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return;
  const serialized = serializePayloadJson(input.payload).slice(0, 60000);
  await upsert(db.insert(ingestionPayloadCache).values({ cacheKey: input.cacheKey.slice(0, 255), sourceKey: input.sourceKey.slice(0, 120), sourceUrl: input.sourceUrl.slice(0, 1000), payload: serialized, latitude: input.latitude?.slice(0, 32) ?? null, longitude: input.longitude?.slice(0, 32) ?? null, lastGoodAt: new Date() }), ingestionPayloadCache.cacheKey, { sourceKey: input.sourceKey.slice(0, 120), sourceUrl: input.sourceUrl.slice(0, 1000), payload: serialized, latitude: input.latitude?.slice(0, 32) ?? null, longitude: input.longitude?.slice(0, 32) ?? null, lastGoodAt: new Date(), updatedAt: new Date() });
}

export type EngagementInput = { eventType: "event_share_clicked" | "ticket_cta_clicked"; eventId?: number; venueSlug?: string; channel?: "native" | "clipboard"; source?: "card" | "detail" | "mobile_bar" };
export async function recordEngagementEvent(input: EngagementInput, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return false;
  await db.insert(engagementEvents).values({ eventType: input.eventType, eventId: input.eventId ?? null, venueSlug: input.venueSlug?.slice(0, 180) ?? null, channel: input.channel ?? null, source: input.source ?? null });
  return true;
}
export async function listEngagementRanking(days = 7, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return { events: [], venues: [] };
  const since = new Date(Date.now() - Math.max(1, Math.min(days, 14)) * 86400000);
  const rows = await db.select().from(engagementEvents).where(gte(engagementEvents.createdAt, since));
  const count = (key: "eventId" | "venueSlug") => Array.from(rows.reduce((map, row) => { const value = row[key]; if (value == null) return map; map.set(String(value), (map.get(String(value)) ?? 0) + 1); return map; }, new Map<string, number>()).entries()).sort((a,b) => b[1]-a[1]).slice(0, 10).map(([id, total]) => ({ id, total }));
  return { events: count("eventId"), venues: count("venueSlug") };
}
export type SiteVisitInput = { eventType: "page_view" | "ticket_click"; sessionId: string; source?: string; medium?: string; campaign?: string; referrer?: string; path?: string; eventId?: number };
const cleanAttribution = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) || null : null;
export async function recordSiteVisit(input: SiteVisitInput, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db || !input.sessionId) return false;
  const values = { eventType: input.eventType, sessionId: input.sessionId.slice(0, 96), source: cleanAttribution(input.source, 80), medium: cleanAttribution(input.medium, 80), campaign: cleanAttribution(input.campaign, 160), referrer: cleanAttribution(input.referrer, 1000), path: cleanAttribution(input.path, 220), eventId: input.eventId ?? null };
  if (input.eventType === "page_view") {
    const existing = await db.select({ id: siteVisits.id }).from(siteVisits).where(and(eq(siteVisits.sessionId, values.sessionId), eq(siteVisits.eventType, "page_view"))).limit(1);
    if (existing.length) return false;
  }
  await db.insert(siteVisits).values(values);
  return true;
}

export async function getInstagramAttributionSummary(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  const empty = { today: 0, last7Days: 0, total: 0, ticketClicks: 0, clickRate: 0, byMedium: [] as Array<{ medium: string; total: number }> };
  if (!db) return empty;
  const rows = await db.select().from(siteVisits).where(or(eq(siteVisits.source, "instagram"), eq(siteVisits.source, "Instagram")));
  const todayStart = saoPauloDayStartUtc(new Date());
  const sevenDaysAgo = Date.now() - 7 * 86400000;
  const pageViews = rows.filter(row => row.eventType === "page_view");
  const clicks = rows.filter(row => row.eventType === "ticket_click");
  const byMedium = Array.from(pageViews.reduce((map, row) => { const medium = row.medium || "(sem UTM medium)"; map.set(medium, (map.get(medium) ?? 0) + 1); return map; }, new Map<string, number>()).entries()).sort((a, b) => b[1] - a[1]).map(([medium, total]) => ({ medium, total }));
  const today = pageViews.filter(row => row.createdAt >= todayStart).length;
  const last7Days = pageViews.filter(row => row.createdAt.getTime() >= sevenDaysAgo).length;
  return { today, last7Days, total: pageViews.length, ticketClicks: clicks.length, clickRate: pageViews.length ? Number((clicks.length / pageViews.length * 100).toFixed(1)) : 0, byMedium };
}

export function eventIdentityKey(sourceUrl: string, eventDate: Date | string) {
  return `${sourceUrl}|${new Date(eventDate).toISOString().slice(0, 10)}`;
}

export function isPublicEventRecord(event: Pick<Event, "isArchived" | "isPublished">) {
  return event.isArchived === 0 && event.isPublished === 1;
}

export function filterEventsForPublicFeed<T extends Pick<Event, "city" | "category" | "genre" | "priceCents" | "eventDate" | "locationName"> & Partial<Pick<Event, "address" | "isArchived" | "isPublished">>>(items: T[], filters: { city?: string; category?: string; genre?: string; venue?: string; maxPriceCents?: number }) {
  return items.filter(event => ((event.isArchived === undefined && event.isPublished === undefined) || isPublicEventRecord(event as Pick<Event, "isArchived" | "isPublished">)) && isAllowedCity(event.city) && isAllowedPersistedGenre(event.genre) && MUSICAL_CATEGORIES.includes(event.category as typeof MUSICAL_CATEGORIES[number]) && (!filters.city || filters.city === "Todas" || event.city === filters.city) && (!filters.category || filters.category === "Todas" || event.category === filters.category) && (!filters.genre || event.genre === filters.genre) && (!filters.venue || event.locationName.toLowerCase().includes(filters.venue.toLowerCase()) || (event.address?.toLowerCase().includes(filters.venue.toLowerCase()) ?? false)) && (filters.maxPriceCents === undefined || event.priceCents <= filters.maxPriceCents));
}


export function saoPauloDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function saoPauloDayStartUtc(date = new Date()) {
  return new Date(`${saoPauloDateKey(date)}T00:00:00-03:00`);
}

export function saoPauloNextDayStartUtc(date = new Date()) {
  return new Date(saoPauloDayStartUtc(date).getTime() + 24 * 60 * 60 * 1000);
}

export function saoPauloHour(date = new Date()) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(date));
}

const PUBLIC_FEED_ROLLOVER_KEY = "public_feed_rollover_hour";
export const DEFAULT_PUBLIC_FEED_ROLLOVER_HOUR = 6;

export function normalizePublicFeedRolloverHour(value: unknown, fallback = DEFAULT_PUBLIC_FEED_ROLLOVER_HOUR) {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 23 ? parsed : fallback;
}

export async function getPublicFeedRolloverHour() {
  const db = await getDb();
  if (!db) return DEFAULT_PUBLIC_FEED_ROLLOVER_HOUR;
  try {
    const [setting] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, PUBLIC_FEED_ROLLOVER_KEY)).limit(1);
    return normalizePublicFeedRolloverHour(setting?.value);
  } catch (error) {
    console.warn("[Settings] Failed to read public feed rollover:", error);
    return DEFAULT_PUBLIC_FEED_ROLLOVER_HOUR;
  }
}

export async function setPublicFeedRolloverHour(value: number) {
  const hour = normalizePublicFeedRolloverHour(value, -1);
  if (hour < 0) throw new Error("Horário de virada inválido");
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  await upsert(db.insert(appSettings).values({ key: PUBLIC_FEED_ROLLOVER_KEY, value: String(hour) }), appSettings.key, { value: String(hour), updatedAt: new Date() });
  return hour;
}

export function getTodayEventWindow(now = new Date(), rolloverHour = DEFAULT_PUBLIC_FEED_ROLLOVER_HOUR) {
  const safeRolloverHour = normalizePublicFeedRolloverHour(rolloverHour);
  const dayStartUtc = saoPauloDayStartUtc(now);
  const startsInRollover = saoPauloHour(now) < safeRolloverHour;
  const windowStartUtc = startsInRollover ? new Date(dayStartUtc.getTime() - 24 * 60 * 60 * 1000) : dayStartUtc;
  return { windowStartUtc, windowEndUtc: saoPauloNextDayStartUtc(now), activeAtUtc: now, rolloverHour: safeRolloverHour };
}

export async function listTodayEvents(options: { size?: number } = {}) {
  const rolloverHour = await getPublicFeedRolloverHour();
  const window = getTodayEventWindow(new Date(), rolloverHour);
  return listEvents({ size: options.size ?? 12, windowStartUtc: window.windowStartUtc, windowEndUtc: window.windowEndUtc, activeAtUtc: window.activeAtUtc, failIfUnavailable: false });
}

export async function listEvents(filters: { failIfUnavailable?: boolean; day?: string; date?: string; startDate?: string; endDate?: string; timeFrom?: string; timeTo?: string; city?: string; category?: string; genre?: string; venue?: string; neighborhood?: string; minPriceCents?: number; maxPriceCents?: number; page?: number; size?: number; windowStartUtc?: Date; windowEndUtc?: Date; activeAtUtc?: Date } = {}) {
  const db = await getDb();
  if (!db) { if (filters.failIfUnavailable !== false) throwDatabaseUnavailable(); return []; }
  const dayStartUtc = filters.windowStartUtc ?? saoPauloDayStartUtc();
  const conditions = [eq(events.isPublished, 1), eq(events.isArchived, 0), gte(events.eventDate, dayStartUtc), sql`${events.city} IN (${sql.join(ALLOWED_CITIES.map(city => sql`${city}`), sql`, `)})`];
  if (filters.windowEndUtc) conditions.push(lt(events.eventDate, filters.windowEndUtc));
  if (filters.activeAtUtc) conditions.push(or(isNull(events.endDate), gt(events.endDate, filters.activeAtUtc))!);
  if (filters.city && filters.city !== "Todas" && ALLOWED_CITIES.includes(filters.city as typeof ALLOWED_CITIES[number])) conditions.push(eq(events.city, filters.city));
  if (filters.category && filters.category !== "Todas") conditions.push(eq(events.category, filters.category as Event["category"]));
  if (filters.genre) conditions.push(eq(events.genre, filters.genre));
  if (filters.venue?.trim()) { const venueSearch = `%${filters.venue.trim()}%`; conditions.push(or(like(events.title, venueSearch), like(events.locationName, venueSearch), like(events.address, venueSearch), like(events.neighborhood, venueSearch), like(events.formattedAddress, venueSearch))!); }
  if (filters.neighborhood?.trim()) { conditions.push(like(events.neighborhood, `%${filters.neighborhood.trim()}%`)); }
  if (filters.minPriceCents !== undefined) conditions.push(sql`${events.priceCents} >= ${filters.minPriceCents}`);
  if (filters.maxPriceCents !== undefined) conditions.push(sql`${events.priceCents} <= ${filters.maxPriceCents}`);
  const eventDateSaoPaulo = sql`(${events.eventDate} AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo')`;
  if (filters.date) conditions.push(sql`${eventDateSaoPaulo}::date = ${filters.date}`);
  if (filters.startDate) conditions.push(sql`${eventDateSaoPaulo}::date >= ${filters.startDate}`);
  if (filters.endDate) conditions.push(sql`${eventDateSaoPaulo}::date <= ${filters.endDate}`);
  if (filters.timeFrom) conditions.push(sql`${eventDateSaoPaulo}::time >= ${`${filters.timeFrom}:00`}`);
  if (filters.timeTo) conditions.push(sql`${eventDateSaoPaulo}::time <= ${`${filters.timeTo}:59`}`);
  if (filters.day === "sexta") conditions.push(sql`EXTRACT(ISODOW FROM ${eventDateSaoPaulo}) = 5`);
  if (filters.day === "sabado") conditions.push(sql`EXTRACT(ISODOW FROM ${eventDateSaoPaulo}) = 6`);
  const page = Math.max(filters.page ?? 1, 1);
  const size = Math.min(Math.max(filters.size ?? 24, 1), 100);
  return db.select().from(events).where(and(...conditions)).orderBy(asc(events.eventDate)).limit(size).offset((page - 1) * size);
}

export async function listFavoriteEventIds(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ eventId: eventFavorites.eventId }).from(eventFavorites).where(eq(eventFavorites.userId, userId));
  return rows.map(row => row.eventId);
}

export async function toggleFavoriteEvent(userId: number, eventId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const event = await db.select({ id: events.id }).from(events).where(and(eq(events.id, eventId), eq(events.isPublished, 1), eq(events.isArchived, 0))).limit(1);
  if (!event[0]) throw new Error("Evento indisponível");
  const existing = await db.select({ id: eventFavorites.id }).from(eventFavorites).where(and(eq(eventFavorites.userId, userId), eq(eventFavorites.eventId, eventId))).limit(1);
  if (existing[0]) {
    await db.delete(eventFavorites).where(eq(eventFavorites.id, existing[0].id));
    return { isFavorite: false } as const;
  }
  await db.insert(eventFavorites).values({ userId, eventId });
  return { isFavorite: true } as const;
}

export async function setEventReminder(userId: number, eventId: number, active: boolean, hoursBefore = 24) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const event = await db.select({ eventDate: events.eventDate }).from(events).where(and(eq(events.id, eventId), eq(events.isPublished, 1), eq(events.isArchived, 0))).limit(1);
  if (!event[0]) throw new Error("Evento indisponível");
  const existing = await db.select({ id: eventReminders.id }).from(eventReminders).where(and(eq(eventReminders.userId, userId), eq(eventReminders.eventId, eventId))).limit(1);
  if (!active) {
    if (existing[0]) await db.delete(eventReminders).where(eq(eventReminders.id, existing[0].id));
    return { active: false, hoursBefore } as const;
  }
  const normalizedHours = [3, 24, 72].includes(hoursBefore) ? hoursBefore : 24;
  const remindAt = new Date(new Date(event[0].eventDate).getTime() - normalizedHours * 60 * 60 * 1000);
  if (existing[0]) {
    await db.update(eventReminders).set({ hoursBefore: normalizedHours, remindAt, isActive: 1, updatedAt: new Date() }).where(eq(eventReminders.id, existing[0].id));
  } else {
    await db.insert(eventReminders).values({ userId, eventId, hoursBefore: normalizedHours, remindAt, isActive: 1 });
  }
  return { active: true, hoursBefore: normalizedHours, remindAt } as const;
}

export async function listUserReminders(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ eventId: eventReminders.eventId, hoursBefore: eventReminders.hoursBefore, remindAt: eventReminders.remindAt }).from(eventReminders).where(and(eq(eventReminders.userId, userId), eq(eventReminders.isActive, 1)));
}

export const PUBLIC_EVENT_STATE = { isPublished: 1 as const, isArchived: 0 as const };

export async function getEventBySlug(slug: string, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(events).where(and(eq(events.slug, slug), eq(events.isPublished, PUBLIC_EVENT_STATE.isPublished), eq(events.isArchived, PUBLIC_EVENT_STATE.isArchived))).limit(1);
  return rows[0];
}

export async function getEventById(id: number, dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db || !Number.isInteger(id) || id < 1) return undefined;
  const rows = await db.select().from(events).where(and(eq(events.id, id), eq(events.isPublished, PUBLIC_EVENT_STATE.isPublished), eq(events.isArchived, PUBLIC_EVENT_STATE.isArchived))).limit(1);
  return rows[0];
}

export async function listRelatedEvents(eventId: number, limit = 4) {
  const current = await getEventById(eventId);
  if (!current) return [];
  const candidates = await listEvents({ size: 50, activeAtUtc: new Date(), failIfUnavailable: false });
  return selectRelatedEvents(current, candidates, limit);
}

export async function listPublicEventsForSitemap(now = new Date()) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ id: events.id, slug: events.slug, eventDate: events.eventDate, updatedAt: events.updatedAt })
    .from(events)
    .where(and(eq(events.isPublished, PUBLIC_EVENT_STATE.isPublished), eq(events.isArchived, PUBLIC_EVENT_STATE.isArchived), gte(events.eventDate, now)))
    .orderBy(asc(events.eventDate));
}

function normalizeEventLocation(data: InsertEvent) {
  const address = data.address ? normalizeLocationText(data.address) : null;
  const vallumGarden = /vallum|valluns/i.test(`${data.locationName} ${address ?? ""}`) && /garden/i.test(`${data.locationName} ${address ?? ""}`);
  const city = vallumGarden ? "Santos" : data.city;
  const neighborhood = data.neighborhood?.trim() || extractNeighborhood(address, data.locationName, city as "Santos" | "Guarujá");
  const formattedAddress = data.formattedAddress?.trim() || address;
  return { ...data, city, address, neighborhood, formattedAddress };
}

async function queueGeocoding(eventId: number, data: InsertEvent, db: Awaited<ReturnType<typeof getDb>>) {
  if (!db || (data.latitude && data.longitude)) return;
  const rawAddress = data.address || data.locationName;
  await upsert(db.insert(geocodingJobs).values({ eventId, addressHash: geocodingAddressHash(rawAddress, data.city), status: "pending", attempts: 0 }), geocodingJobs.eventId, { addressHash: geocodingAddressHash(rawAddress, data.city), status: "pending", lastError: null, updatedAt: new Date() });
}

function saoPauloCalendarDateForDb(value: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function assertEventDateIsCurrentOrFuture(eventDate: Date, now = new Date(), title?: string) {
  if (!(eventDate instanceof Date) || Number.isNaN(eventDate.getTime())) throw new Error("Evento rejeitado: data nula ou inválida");
  const eventDay = saoPauloCalendarDateForDb(eventDate);
  const today = saoPauloCalendarDateForDb(now);
  if (eventDay < today) throw new Error("Evento rejeitado: data anterior ao dia atual");
  const normalizedTitle = String(title ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const month = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", month: "numeric" }).format(eventDate));
  if (/\bcarnaval\b/.test(normalizedTitle) && (month < 2 || month > 3)) throw new Error("Evento rejeitado: data incompatível com o tema sazonal Carnaval");
  if (/(reveillon|ano novo|virada)/.test(normalizedTitle) && month !== 12 && month !== 1) throw new Error("Evento rejeitado: data incompatível com o tema sazonal de Ano Novo");
  if (/\bnatal\b/.test(normalizedTitle) && month !== 12) throw new Error("Evento rejeitado: data incompatível com o tema sazonal Natal");
}

function titleTokens(value: string) {
  return new Set(normalizeLocationText(value).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter(token => token.length > 2));
}

export function fuzzyTitleSimilarity(left: string, right: string) {
  const a = titleTokens(left);
  const b = titleTokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  const intersection = Array.from(a).filter(token => b.has(token)).length;
  const union = new Set([...Array.from(a), ...Array.from(b)]).size;
  return union > 0 ? intersection / union : 0;
}

export function isFuzzyDuplicateEventForTest(left: Pick<InsertEvent, "title" | "eventDate" | "locationName" | "city">, right: Pick<InsertEvent, "title" | "eventDate" | "locationName" | "city">) {
  return left.city === right.city && saoPauloDateKey(left.eventDate) === saoPauloDateKey(right.eventDate) && normalizeLocationText(left.locationName) === normalizeLocationText(right.locationName) && fuzzyTitleSimilarity(left.title, right.title) >= 0.6;
}

export function normalizeEventIdentityForDuplicateReport(input: { title: string; eventDate: Date | string; locationName?: string | null; city?: string | null }) {
  const normalizeIdentityText = (value: string) => normalizeLocationText(value).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return [
    normalizeIdentityText(input.title),
    saoPauloDateKey(new Date(input.eventDate)),
    normalizeIdentityText(input.locationName ?? ""),
    normalizeIdentityText(input.city ?? ""),
  ].join("|");
}

export type ExactDuplicateDiagnosticRecord = {
  table: "events" | "discoveredEventCandidates";
  id: number;
  title: string;
  sourceUrl: string | null;
  eventDate: Date;
  locationName: string | null;
  city: string;
  status: string;
};
export type ExactDuplicateDiagnosticGroup = { key: string; count: number; records: ExactDuplicateDiagnosticRecord[] };
export type ExactDuplicateDiagnosticReport = { sourceUrlGroups: ExactDuplicateDiagnosticGroup[]; identityGroups: ExactDuplicateDiagnosticGroup[]; scanned: number };

export async function listExactDuplicateDiagnostics(limit = 100): Promise<ExactDuplicateDiagnosticReport> {
  const db = await getDb();
  if (!db) return { sourceUrlGroups: [], identityGroups: [], scanned: 0 };
  const eventRows = await db.select({ id: events.id, title: events.title, sourceUrl: events.sourceUrl, eventDate: events.eventDate, locationName: events.locationName, city: events.city, isPublished: events.isPublished, isArchived: events.isArchived }).from(events);
  const candidateRows = await db.select({ id: discoveredEventCandidates.id, title: discoveredEventCandidates.title, sourceUrl: discoveredEventCandidates.canonicalUrl, eventDate: discoveredEventCandidates.eventDate, locationName: discoveredEventCandidates.venueNameRaw, city: discoveredEventCandidates.city, status: discoveredEventCandidates.status }).from(discoveredEventCandidates);
  const records: ExactDuplicateDiagnosticRecord[] = [
    ...eventRows.map(row => ({ ...row, table: "events" as const, status: row.isArchived ? "archived" : row.isPublished ? "published" : "draft" })),
    ...candidateRows.map(row => ({ ...row, table: "discoveredEventCandidates" as const, status: row.status })),
  ];
  const groupBy = (keyOf: (record: ExactDuplicateDiagnosticRecord) => string) => {
    const groups = new Map<string, ExactDuplicateDiagnosticRecord[]>();
    for (const record of records) {
      const key = keyOf(record);
      if (!key) continue;
      const group = groups.get(key) ?? [];
      group.push(record);
      groups.set(key, group);
    }
    return Array.from(groups, ([key, group]) => ({ key, count: group.length, records: group })).filter(group => group.count > 1).slice(0, Math.min(100, Math.max(1, limit)));
  };
  return {
    sourceUrlGroups: groupBy(record => normalizeDiscoveredSourceUrl(record.sourceUrl ?? "") ?? ""),
    identityGroups: groupBy(record => normalizeEventIdentityForDuplicateReport(record)),
    scanned: records.length,
  };
}

export type PotentialEventCollision = {
  key: string;
  similarity: number;
  civilDate: string;
  venue: string;
  recommendedKeepId: number;
  left: Pick<Event, "id" | "title" | "eventDate" | "locationName" | "city" | "priceCents" | "imageUrl" | "latitude" | "longitude" | "sourceUrl">;
  right: Pick<Event, "id" | "title" | "eventDate" | "locationName" | "city" | "priceCents" | "imageUrl" | "latitude" | "longitude" | "sourceUrl">;
};

export async function listPotentialEventCollisions(limit = 100): Promise<PotentialEventCollision[]> {
  const db = await getDb();
  if (!db) throwDatabaseUnavailable();
  const rows = await db.select({ id: events.id, title: events.title, eventDate: events.eventDate, locationName: events.locationName, city: events.city, priceCents: events.priceCents, imageUrl: events.imageUrl, latitude: events.latitude, longitude: events.longitude, sourceUrl: events.sourceUrl }).from(events).where(and(eq(events.isPublished, 1), eq(events.isArchived, 0))).orderBy(asc(events.eventDate));
  const collisions: PotentialEventCollision[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    for (let next = index + 1; next < rows.length; next += 1) {
      const left = rows[index];
      const right = rows[next];
      if (!isFuzzyDuplicateEventForTest(left as InsertEvent, right as InsertEvent)) continue;
      const similarity = fuzzyTitleSimilarity(left.title, right.title);
      const leftQuality = eventQuality(left);
      const rightQuality = eventQuality(right);
      collisions.push({ key: `${left.id}:${right.id}`, similarity, civilDate: saoPauloDateKey(left.eventDate), venue: left.locationName, recommendedKeepId: rightQuality > leftQuality ? right.id : left.id, left, right });
      if (collisions.length >= limit) return collisions;
    }
  }
  return collisions;
}

function eventQuality(event: Pick<InsertEvent, "priceCents" | "imageUrl" | "latitude" | "longitude" | "description">) {
  return (Number(event.priceCents ?? 0) > 0 ? 2 : 0) + (event.imageUrl ? 1 : 0) + (event.latitude && event.longitude ? 1 : 0) + (event.description ? 1 : 0);
}

export function classifyEventChanges(previous: Pick<Event, "eventDate" | "locationName" | "city" | "priceCents" | "priceNote">, incoming: Pick<InsertEvent, "eventDate" | "locationName" | "city" | "priceCents" | "priceNote">) {
  const previousDate = new Date(previous.eventDate).getTime();
  const incomingDate = new Date(incoming.eventDate).getTime();
  const previousNote = String(previous.priceNote ?? "").trim();
  const incomingNote = String(incoming.priceNote ?? "").trim();
  return {
    priceChanged: Number(previous.priceCents ?? 0) !== Number(incoming.priceCents ?? 0),
    lotChanged: previousNote !== incomingNote && Boolean(previousNote || incomingNote),
    dateChanged: previousDate !== incomingDate,
    locationChanged: previous.locationName.trim() !== incoming.locationName.trim() || previous.city !== incoming.city,
  };
}

function isArticketEvent(data: Pick<InsertEvent, "sourceType" | "sourceUrl">) {
  return data.sourceType === "articket" || data.sourceUrl?.toLowerCase().includes("articket.com.br/e/") === true;
}

async function recordEventTicketSnapshot(eventId: number, data: Pick<InsertEvent, "priceCents" | "priceNote" | "sourceUrl">, db: Awaited<ReturnType<typeof getDb>>) {
  if (!db || !isArticketEvent(data)) return;
  await db.insert(eventPriceHistory).values({
    eventId,
    priceCents: Number(data.priceCents ?? 0),
    priceNote: data.priceNote?.trim().slice(0, 255) || null,
    sourceUrl: data.sourceUrl?.slice(0, 1000) || null,
  });
}

async function recordEventChangeAlerts(eventId: number, previous: Pick<Event, "eventDate" | "locationName" | "city" | "priceCents" | "priceNote">, incoming: InsertEvent, db: Awaited<ReturnType<typeof getDb>>) {
  if (!db || !isArticketEvent(incoming)) return;
  const changes = classifyEventChanges(previous, incoming);
  if (changes.priceChanged || changes.lotChanged) {
    await recordOperationalAlert({
      dbOverride: db,
      integration: "public",
      alertType: changes.lotChanged && !changes.priceChanged ? "ticket_lot_changed" : "ticket_price_changed",
      severity: "INFO",
      title: "Preço/lote de ingresso atualizado",
      message: `Evento #${eventId}: preço ${previous.priceCents} → ${incoming.priceCents} centavos${changes.lotChanged ? `; lote: ${String(previous.priceNote ?? "não informado")} → ${String(incoming.priceNote ?? "não informado")}` : ""}.`,
    });
  }
  const criticalChanges: string[] = [];
  if (changes.dateChanged) criticalChanges.push(`data/horário ${new Date(previous.eventDate).toISOString()} → ${new Date(incoming.eventDate).toISOString()}`);
  if (changes.locationChanged) criticalChanges.push(`local ${previous.locationName}, ${previous.city} → ${incoming.locationName}, ${incoming.city}`);
  if (criticalChanges.length > 0) {
    await recordOperationalAlert({
      dbOverride: db,
      integration: "public",
      alertType: "event_structure_changed",
      severity: "WARNING",
      title: "Alteração crítica no evento detectada",
      message: `Evento #${eventId}: ${criticalChanges.join("; ")}.`,
    });
  }
}

/** Preserve a durable external flyer when a later collection only supplies an empty or venue fallback image. */
export function preserveExistingEventCover(existingImageUrl: string | null | undefined, incomingImageUrl: string | null | undefined) {
  const existing = existingImageUrl?.trim() ?? "";
  const incoming = incomingImageUrl?.trim() ?? "";
  if (/^https:\/\//i.test(existing) && (!incoming || isVenueCoverAsset(incoming))) return existing;
  return incoming;
}

export async function saveEvent(data: InsertEvent) {
  const normalizedLocation = normalizeEventLocation(data);
  const incomingImageUrl = normalizedLocation.imageUrl?.trim() || "";
  const durableImageUrl = await persistRemoteImage(incomingImageUrl, "event-covers");
  const normalized = {
    ...normalizedLocation,
    description: sanitizeEventText(normalizedLocation.description),
    imageUrl: durableImageUrl || incomingImageUrl || resolveVenueCoverFallback(normalizedLocation),
  };
  if (!isAllowedCity(normalized.city)) throw new Error("WeekendVibes aceita apenas Santos ou Guarujá");
  if (normalized.genre != null && !isAllowedPersistedGenre(normalized.genre)) throw new Error("Gênero fora da taxonomia permitida");
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const stableSourceUrl = isArticketEvent(normalized);
  const identityCondition = stableSourceUrl
    ? sql`${events.sourceUrl} = ${normalized.sourceUrl}`
    : normalized.sourceHash
      ? or(eq(events.sourceHash, normalized.sourceHash), and(sql`${events.sourceUrl} = ${normalized.sourceUrl}`, eq(events.eventDate, normalized.eventDate)))
      : and(sql`${events.sourceUrl} = ${normalized.sourceUrl}`, eq(events.eventDate, normalized.eventDate));
  const existing = await db.select({ id: events.id, title: events.title, eventDate: events.eventDate, locationName: events.locationName, city: events.city, category: events.category, priceCents: events.priceCents, priceNote: events.priceNote, imageUrl: events.imageUrl, latitude: events.latitude, longitude: events.longitude, description: events.description, sourceUrl: events.sourceUrl, isPublished: events.isPublished }).from(events).where(identityCondition).limit(1);
  if (existing[0]?.isPublished === 1 && existing[0].eventDate.getTime() !== normalized.eventDate.getTime()) {
    return { created: false, id: existing[0].id, duplicate: true, updated: false } as const;
  }
  assertEventDateIsCurrentOrFuture(normalized.eventDate, new Date(), normalized.title);
  const dayStartUtc = saoPauloDayStartUtc(normalized.eventDate);
  const nextDayStartUtc = saoPauloNextDayStartUtc(normalized.eventDate);
  const fuzzyCandidates = existing[0]
    ? []
    : await db.select({ id: events.id, title: events.title, eventDate: events.eventDate, locationName: events.locationName, city: events.city, category: events.category, priceCents: events.priceCents, priceNote: events.priceNote, imageUrl: events.imageUrl, latitude: events.latitude, longitude: events.longitude, description: events.description, sourceUrl: events.sourceUrl, isPublished: events.isPublished })
      .from(events)
      .where(and(eq(events.city, normalized.city), gte(events.eventDate, dayStartUtc), lt(events.eventDate, nextDayStartUtc)))
      .orderBy(asc(events.eventDate))
      .limit(50);
  const duplicate = existing[0] ?? fuzzyCandidates.find(candidate => isFuzzyDuplicateEventForTest(normalized, candidate as InsertEvent));
  if (duplicate) {
    const identityMatch = Boolean(existing[0]);
    const keepIncoming = identityMatch || eventQuality(normalized) > eventQuality(duplicate);
    if (keepIncoming) {
      const merged = { ...normalized, category: duplicate.category === "show" && normalized.category === "balada" ? "show" : normalized.category, latitude: normalized.latitude || duplicate.latitude, longitude: normalized.longitude || duplicate.longitude, imageUrl: preserveExistingEventCover(duplicate.imageUrl, normalized.imageUrl) || duplicate.imageUrl || normalized.imageUrl, description: normalized.description || duplicate.description, isPublished: normalized.isPublished === 0 ? (duplicate.isPublished ?? 0) : normalized.isPublished, updatedAt: new Date() };
      await recordEventChangeAlerts(duplicate.id, duplicate, normalized, db);
      await db.update(events).set(merged).where(eq(events.id, duplicate.id));
      const changes = classifyEventChanges(duplicate, normalized);
      if (changes.priceChanged || changes.lotChanged) await recordEventTicketSnapshot(duplicate.id, normalized, db);
      await queueGeocoding(duplicate.id, merged, db);
    }
    return { created: false, id: duplicate.id, duplicate: true, updated: keepIncoming };
  }
  const inserted = await db.insert(events).values(normalized).onConflictDoUpdate({
    target: events.slug,
    set: { ...normalized, updatedAt: new Date() },
  }).returning({ id: events.id });
  const eventId = Number(inserted[0]?.id ?? 0);
  if (eventId > 0) {
    await recordEventTicketSnapshot(eventId, normalized, db);
    await queueGeocoding(eventId, normalized, db);
  }
  return { created: eventId > 0, id: eventId > 0 ? eventId : undefined, updated: false };
}

export async function backfillRemoteEventCovers(input: { limit?: number; dryRun?: boolean } = {}) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const limit = Math.min(500, Math.max(1, Math.trunc(input.limit ?? 500)));
  const rows = await db.select({ id: events.id, imageUrl: events.imageUrl }).from(events).where(and(eq(events.isArchived, 0), isNotNull(events.imageUrl))).orderBy(asc(events.id)).limit(limit);
  const candidates = rows.filter(row => /^https?:\/\//i.test(String(row.imageUrl ?? "")));
  let persisted = 0;
  let failed = 0;
  for (const row of candidates) {
    const durableUrl = await persistRemoteImage(row.imageUrl, "event-covers");
    if (!durableUrl || durableUrl === row.imageUrl || !durableUrl.startsWith("/manus-storage/")) {
      failed += 1;
      continue;
    }
    if (!input.dryRun) await db.update(events).set({ imageUrl: durableUrl, updatedAt: new Date() }).where(eq(events.id, row.id));
    persisted += 1;
  }
  return { scanned: rows.length, candidates: candidates.length, persisted, failed, dryRun: input.dryRun === true };
}

export async function updateEvent(id: number, input: Partial<InsertEvent>) {
  if (!Number.isInteger(id) || id <= 0) throw new Error("ID de evento inválido");
  if (input.city && !isAllowedCity(input.city)) throw new Error("WeekendVibes aceita apenas Santos ou Guarujá");
  if (input.genre != null && !isAllowedPersistedGenre(input.genre)) throw new Error("Gênero fora da taxonomia permitida");
  if (input.eventDate) assertEventDateIsCurrentOrFuture(input.eventDate, new Date(), input.title);
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const existing = await db.select({ id: events.id, title: events.title, eventDate: events.eventDate }).from(events).where(eq(events.id, id)).limit(1);
  if (!existing[0]) return { updated: false, id } as const;
  const effectiveDate = input.eventDate ?? existing[0].eventDate;
  const effectiveTitle = input.title ?? existing[0].title;
  assertEventDateIsCurrentOrFuture(effectiveDate, new Date(), effectiveTitle);
  const normalized = { ...input, ...(input.address !== undefined ? { address: input.address ? normalizeLocationText(input.address) : null } : {}), updatedAt: new Date() };
  await db.update(events).set(normalized).where(eq(events.id, id));
  if (input.address !== undefined || input.locationName !== undefined || !input.latitude || !input.longitude) {
    const current = await db.select({ address: events.address, locationName: events.locationName, city: events.city, latitude: events.latitude, longitude: events.longitude }).from(events).where(eq(events.id, id)).limit(1);
    if (current[0]) await queueGeocoding(id, { ...current[0], address: current[0].address ?? undefined, locationName: current[0].locationName, city: current[0].city, latitude: current[0].latitude ?? undefined, longitude: current[0].longitude ?? undefined } as InsertEvent, db);
  }
  return { updated: true, id } as const;
}

export type DraftEventRecord = {
  id: number;
  title: string;
  eventDate: string;
  locationName: string;
  address: string | null;
  city: "Santos" | "Guarujá";
  category: "show" | "balada" | "evento_musical";
  genre: string | null;
  sourceUrl: string | null;
  sourceType: string | null;
  imageUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

export async function listDraftEvents(input: { sourceType?: "all" | "instagram"; limit?: number } = {}) {
  const db = await getDb();
  const limit = Math.min(100, Math.max(1, Math.trunc(input.limit ?? 50)));
  if (!db) throwDatabaseUnavailable();
  const conditions = [eq(events.isPublished, 0), eq(events.isArchived, 0)];
  if (input.sourceType === "instagram") conditions.push(like(events.sourceType, "instagram%"));
  const where = and(...conditions);
  const [rows, countRows] = await Promise.all([
    db.select({
      id: events.id,
      title: events.title,
      eventDate: events.eventDate,
      locationName: events.locationName,
      address: events.address,
      city: events.city,
      category: events.category,
      genre: events.genre,
      sourceUrl: events.sourceUrl,
      sourceType: events.sourceType,
      imageUrl: events.imageUrl,
      createdAt: events.createdAt,
      updatedAt: events.updatedAt,
    }).from(events).where(where).orderBy(desc(events.updatedAt)).limit(limit),
    db.select({ count: sql<number>`count(*)` }).from(events).where(where),
  ]);
  const items = rows.map(row => ({
    ...row,
    id: Number(row.id),
    eventDate: row.eventDate.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    city: row.city as DraftEventRecord["city"],
    category: row.category as DraftEventRecord["category"],
  } satisfies DraftEventRecord));
  return { items, total: Number(countRows[0]?.count ?? 0) || 0, limit } as const;
}

export async function updateEventsPublication(ids: number[]) {
  const normalizedIds = Array.from(new Set(ids.filter(id => Number.isInteger(id) && id > 0)));
  if (normalizedIds.length === 0) return { updated: 0, ids: [] as number[] } as const;
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const result = await db.update(events).set({ isPublished: 1, isArchived: 0, updatedAt: new Date() }).where(inArray(events.id, normalizedIds));
  const updated = Number((result as { affectedRows?: number }).affectedRows ?? 0);
  return { updated, ids: normalizedIds.slice(0, updated || normalizedIds.length) } as const;
}

export async function deleteEvents(ids: number[]) {
  const normalizedIds = Array.from(new Set(ids.filter(id => Number.isInteger(id) && id > 0)));
  if (normalizedIds.length === 0) return { deleted: 0, deletedIds: [] as number[] } as const;
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  return db.transaction(async tx => {
    const deletedIds: number[] = [];
    for (const id of normalizedIds) {
      await tx.delete(eventFavorites).where(eq(eventFavorites.eventId, id));
      await tx.delete(eventReminders).where(eq(eventReminders.eventId, id));
      await tx.delete(geocodingJobs).where(eq(geocodingJobs.eventId, id));
      await tx.delete(geocodingAuditLogs).where(eq(geocodingAuditLogs.eventId, id));
      const result = await tx.delete(events).where(eq(events.id, id));
      if (Number((result as { affectedRows?: number }).affectedRows ?? 0) > 0) deletedIds.push(id);
    }
    return { deleted: deletedIds.length, deletedIds } as const;
  });
}

export async function deleteEvent(id: number) {
  if (!Number.isInteger(id) || id <= 0) throw new Error("ID de evento inválido");
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  return db.transaction(async tx => {
    const favorites = await tx.delete(eventFavorites).where(eq(eventFavorites.eventId, id));
    const reminders = await tx.delete(eventReminders).where(eq(eventReminders.eventId, id));
    const geocoding = await tx.delete(geocodingJobs).where(eq(geocodingJobs.eventId, id));
    const geocodingAudit = await tx.delete(geocodingAuditLogs).where(eq(geocodingAuditLogs.eventId, id));
    const result = await tx.delete(events).where(eq(events.id, id));
    const affectedRows = Number((result as { affectedRows?: number }).affectedRows ?? 0);
    return {
      deleted: affectedRows > 0,
      id,
      deletedDependencies: {
        favorites: Number((favorites as { affectedRows?: number }).affectedRows ?? 0),
        reminders: Number((reminders as { affectedRows?: number }).affectedRows ?? 0),
        geocodingJobs: Number((geocoding as { affectedRows?: number }).affectedRows ?? 0),
        geocodingAuditLogs: Number((geocodingAudit as { affectedRows?: number }).affectedRows ?? 0),
      },
    } as const;
  });
}

/**
 * Hard-deletes only events whose scheduled start has passed.
 *
 * eventDate is persisted as an absolute timestamp. UTC_TIMESTAMP() compares
 * that instant independently of the database server timezone; the application
 * presents and schedules this policy in America/Sao_Paulo (UTC-3), so DST or
 * server-local settings cannot shift the deletion boundary.
 */
export async function deleteExpiredEvents(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const result = await db.delete(events).where(sql`${events.eventDate} < CURRENT_TIMESTAMP`);
  return Number((result as { affectedRows?: number }).affectedRows ?? 0);
}

export function shouldArchiveExpiredSoldOutEvent(event: Pick<Event, "eventDate" | "endDate" | "priceNote" | "ticketStatus" | "isArchived" | "isPublished">, now = new Date()) {
  const soldOut = event.ticketStatus === "sold_out" || (event.ticketStatus === undefined && (event.priceNote?.toLowerCase().includes("vendas encerradas") ?? false));
  const eventEnd = event.endDate ?? event.eventDate;
  return event.isArchived === 0 && event.isPublished === 1 && soldOut && new Date(eventEnd).getTime() < now.getTime();
}

export async function archiveExpiredSoldOutEvents(dbOverride?: Awaited<ReturnType<typeof getDb>>) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const result = await db.update(events)
    .set({ isArchived: 1, isPublished: 0, updatedAt: new Date() })
    .where(and(
      eq(events.isArchived, 0),
      eq(events.isPublished, 1),
      sql`COALESCE(${events.endDate}, ${events.eventDate}) < NOW()`,
      eq(events.ticketStatus, "sold_out"),
    ));
  return Number((result as { affectedRows?: number }).affectedRows ?? 0);
}

export async function archivePastEvents(dbOverride?: Awaited<ReturnType<typeof getDb>>, now = new Date()) {
  const db = dbOverride ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const cutoff = saoPauloDayStartUtc(now);
  const result = await db.update(events)
    .set({ isArchived: 1, updatedAt: now })
    .where(and(eq(events.isArchived, 0), lt(events.eventDate, cutoff)));
  return Number((result as { affectedRows?: number }).affectedRows ?? 0);
}
