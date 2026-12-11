import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import {
  buildInstagramStoriesScraperPayload,
  INSTAGRAM_TARGETS,
  normalizeInstagramMediaPayload,
  getApifySyncTimeoutMs,
  runInstagramPipeline,
  type InstagramPost,
} from "./instagram-pipeline";
import {
  findIngestionRunByApifyActor,
  findIngestionRunById,
  finishIngestionRun,
  linkIngestionRunToApifyActor,
  listOpenIngestionRunsByRoutine,
  setIngestionRunDetails,
  startIngestionRun,
} from "./ingestion-reports";
import { hasValidInternalCronSecret } from "./_core/cron-auth";
import { redactError } from "./_core/security";
import { claimApifyDailyRequest, claimApifyProcessedItem, completeApifyProcessedItem, getApifyBudgetBlockAlert, recordOperationalAlert } from "./db";

export const DEFAULT_APIFY_STORIES_ACTOR_ID = "zaver.api~instagram-stories-highlights-scraper";

export function normalizeApifyActorId(value: string) {
  const actorId = value.trim();
  if (!actorId) return DEFAULT_APIFY_STORIES_ACTOR_ID;
  const separatorIndex = actorId.indexOf("/");
  return separatorIndex >= 0
    ? `${actorId.slice(0, separatorIndex)}~${actorId.slice(separatorIndex + 1)}`
    : actorId;
}

const ACTOR_ID = normalizeApifyActorId(process.env.APIFY_STORIES_ACTOR_ID || DEFAULT_APIFY_STORIES_ACTOR_ID);
const DATASET_TIMEOUT_MS = 30_000;
const DATASET_PAGE_SIZE = 100;
const RUN_STATUS_TIMEOUT_MS = 15_000;
const RECONCILIATION_BATCH_SIZE = 2;
const RECONCILIATION_MAX_BATCHES = 6;
const RECONCILIATION_GLOBAL_TIMEOUT_MS = 45_000;
export const APIFY_STORIES_WATCHDOG_TTL_MS = 2 * 60 * 60 * 1000;

type ApifyDispatchFailure = Error & {
  apifyStatus?: number;
  apifyCode?: "APIFY_ACTOR_NOT_FOUND" | "APIFY_ACTOR_REQUEST_INVALID";
  safeMessage?: string;
};

function createApifyDispatchFailure(status: number, detail: string): ApifyDispatchFailure {
  const actorFailure = status === 404;
  const suffix = detail ? ` Detalhe sanitizado: ${detail}` : "";
  const error = new Error(
    actorFailure
      ? `Erro na Apify (404): Actor público ou credencial não encontrada. Verifique APIFY_STORIES_ACTOR_ID e APIFY_API_TOKEN.${suffix}`
      : `Erro na Apify (400): payload do Actor ou credencial rejeitada. Verifique a configuração da integração.${suffix}`
  ) as ApifyDispatchFailure;
  error.apifyStatus = status;
  error.apifyCode = actorFailure ? "APIFY_ACTOR_NOT_FOUND" : "APIFY_ACTOR_REQUEST_INVALID";
  error.safeMessage = error.message;
  return error;
}

function getApifyDispatchFailure(error: unknown) {
  const candidate = error as Partial<ApifyDispatchFailure>;
  if (candidate.apifyStatus === 404 || candidate.apifyStatus === 400) {
    return {
      status: 502,
      error: candidate.apifyCode ?? "APIFY_ACTOR_REQUEST_FAILED",
      message: candidate.safeMessage ?? "A configuração do Actor Apify não pôde ser validada.",
    } as const;
  }
  return null;
}

export function getConfiguredApifyStoriesActorId() {
  return ACTOR_ID;
}

export function sanitizeApifyWebhookBaseUrl(value: string) {
  const raw = value.trim();
  const markdownLink = raw.match(/^\[[^\]]+\]\((https?:\/\/[^)]+)\)(.*)$/i);
  const candidate = (markdownLink ? `${markdownLink[1]}${markdownLink[2]}` : raw).trim();
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("SCHEDULED_TASK_ENDPOINT_BASE deve ser uma URL HTTPS absoluta válida.");
  }
  if (url.protocol !== "https:") {
    throw new Error("SCHEDULED_TASK_ENDPOINT_BASE deve usar HTTPS.");
  }
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/$/, "");
}

function getWebhookBaseUrl() {
  const configured = process.env.SCHEDULED_TASK_ENDPOINT_BASE?.trim();
  return configured ? sanitizeApifyWebhookBaseUrl(configured) : "";
}

function encodeWebhooks(webhookUrl: string, callbackToken: string) {
  return Buffer.from(JSON.stringify([
    {
      eventTypes: ["ACTOR.RUN.SUCCEEDED", "ACTOR.RUN.FAILED", "ACTOR.RUN.TIMED_OUT", "ACTOR.RUN.ABORTED"],
      requestUrl: webhookUrl,
      headersTemplate: JSON.stringify({ "x-apify-signature": callbackToken }),
      payloadTemplate: '{"resource":{{resource}}}',
    },
  ])).toString("base64");
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = getApifySyncTimeoutMs()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response: globalThis.Response) {
  const text = await response.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

function safeTokenEqual(actual: unknown, expected: unknown) {
  if (typeof actual !== "string" || typeof expected !== "string" || !actual || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isApifyTimeoutError(error: unknown) {
  return error instanceof Error && (error.name === "AbortError" || /aborted|timeout|timed out|tempo limite/i.test(error.message));
}

export function sanitizeApifyDiagnostic(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text
    .replace(/([?&](?:access[_-]?token|api[_-]?key|authorization|cookie|password|secret|signature|token|webhook)=)[^&#\s]+/gi, "$1[redacted]")
    .replace(/(Bearer\s+|Basic\s+|apify_api_)[A-Za-z0-9._~+\/-]+/gi, "$1[redacted]")
    .replace(/((?:token|secret|api[_-]?key|cookie|authorization|password|signature)\s*[:=]\s*["']?)[^\s,"'}]+/gi, "$1[redacted]")
    .replace(/https?:\/\/[^\s"']+/gi, match => {
      try {
        const url = new URL(match);
        for (const key of Array.from(url.searchParams.keys())) {
          if (/access[_-]?token|api[_-]?key|authorization|cookie|password|secret|signature|token|webhook/i.test(key)) url.searchParams.set(key, "[redacted]");
        }
        return url.toString();
      } catch {
        return match;
      }
    })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

export function readApifyErrorDetail(payload: Record<string, unknown>) {
  const error = payload.error && typeof payload.error === "object" ? payload.error as Record<string, unknown> : {};
  const candidates = [error.message, error.details, payload.message, payload.details, payload.raw];
  const parts = candidates
    .filter(value => (typeof value === "string" && value.trim().length > 0) || (value && typeof value === "object"))
    .map(value => sanitizeApifyDiagnostic(value))
    .filter(Boolean);
  return Array.from(new Set(parts)).join(" | ").slice(0, 500);
}

function isSessionCredentialFailure(status: number, detail: string) {
  return [401, 403].includes(status) && /cookie|session|login|checkpoint|authentication|unauthorized|forbidden|token/i.test(detail);
}

function readResource(body: unknown) {
  const root = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const resource = root.resource && typeof root.resource === "object" ? root.resource as Record<string, unknown> : root;
  return {
    id: typeof resource.id === "string" ? resource.id : typeof resource.runId === "string" ? resource.runId : "",
    defaultDatasetId: typeof resource.defaultDatasetId === "string" ? resource.defaultDatasetId : "",
    status: typeof resource.status === "string" ? resource.status : "",
  };
}

export type ApifyReconciliationRun = {
  id: number;
  status: string;
  sourceKey?: string | null;
  details: string | null;
};

export type ApifyRunStatusSnapshot = {
  actorRunId: string;
  status: string;
  datasetId: string;
};

export async function fetchApifyRunStatus(actorRunId: string, token = process.env.APIFY_API_TOKEN?.trim() ?? ""): Promise<ApifyRunStatusSnapshot> {
  if (!token) throw new Error("APIFY_TOKEN_MISSING");
  const response = await fetchWithTimeout(
    `https://api.apify.com/v2/actor-runs/${encodeURIComponent(actorRunId)}`,
    { headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": "WeekendVibes/1.0" } },
    RUN_STATUS_TIMEOUT_MS,
  );
  const payload = await readJson(response);
  if (!response.ok) {
    const detail = readApifyErrorDetail(payload);
    throw new Error(`APIFY_RUN_STATUS_FAILED_${response.status}${detail ? `: ${detail}` : ""}`);
  }
  const data = payload.data && typeof payload.data === "object" ? payload.data as Record<string, unknown> : payload;
  const status = typeof data.status === "string" ? data.status.toUpperCase() : "";
  const datasetId = typeof data.defaultDatasetId === "string" ? data.defaultDatasetId : "";
  if (!status) throw new Error("APIFY_RUN_STATUS_MISSING");
  return { actorRunId, status, datasetId };
}

function readRunDetails(rawDetails: string | null) {
  try { return rawDetails ? JSON.parse(rawDetails) as Record<string, unknown> : {}; } catch { return {}; }
}

export async function reconcileApifyStoriesRun(
  run: ApifyReconciliationRun,
  options: { processDatasetImpl?: typeof processDataset; token?: string } = {},
) {
  const details = readRunDetails(run.details);
  const actorRunId = typeof details.actorRunId === "string" ? details.actorRunId : (run.sourceKey ?? "").replace(/^instagram:apify:/, "");
  if (!actorRunId) return { runId: run.id, status: "unverified" as const, reason: "ACTOR_RUN_ID_MISSING" };
  const token = options.token ?? process.env.APIFY_API_TOKEN?.trim() ?? "";
  if (!token) return { runId: run.id, status: "unverified" as const, reason: "APIFY_TOKEN_MISSING" };
  const snapshot = await fetchApifyRunStatus(actorRunId, token);
  if (snapshot.status === "SUCCEEDED") {
    const datasetId = snapshot.datasetId || (typeof details.datasetId === "string" ? details.datasetId : "");
    if (!datasetId) throw new Error("DATASET_REFERENCE_MISSING");
    const processDatasetImpl = options.processDatasetImpl ?? processDataset;
    const processed = await processDatasetImpl(run as Awaited<ReturnType<typeof findIngestionRunByApifyActor>>, datasetId, actorRunId, token);
    return { runId: run.id, actorRunId, datasetId, ...(processed ?? {}), status: processed?.status === "partial" ? "partial" as const : "succeeded" as const };
  }
  if (["FAILED", "ABORTED", "TIMED_OUT"].includes(snapshot.status)) {
    const actorTimedOut = snapshot.status === "TIMED_OUT";
    await finishIngestionRun(run.id, {
      status: "failed",
      failedCount: 1,
      httpStatus: actorTimedOut ? 504 : 502,
      details: {
        ...details,
        provider: "apify",
        actorRunId,
        status: snapshot.status,
        error: actorTimedOut ? "ACTOR_TIMEOUT" : snapshot.status === "ABORTED" ? "ACTOR_ABORTED" : "ACTOR_FAILED",
        kind: actorTimedOut ? "actor_timeout" : snapshot.status === "ABORTED" ? "actor_aborted" : "actor_failed",
        reconciledAt: new Date().toISOString(),
      },
      onlyIfOpen: true,
    });
    return { runId: run.id, status: "failed" as const, actorRunId, providerStatus: snapshot.status };
  }
  return { runId: run.id, status: "pending" as const, actorRunId, providerStatus: snapshot.status };
}

type ReconciliationBatchResult = { status: "succeeded" | "partial" | "failed"; nextOffset?: number | null; [key: string]: unknown };

export async function reconcileApifyStoriesInBatches(
  initialRun: ApifyReconciliationRun,
  reconcileBatch: (run: ApifyReconciliationRun) => Promise<ReconciliationBatchResult>,
  options: { maxBatches?: number; globalTimeoutMs?: number } = {},
) {
  const maxBatches = Math.max(1, Math.min(10, Math.floor(options.maxBatches ?? RECONCILIATION_MAX_BATCHES)));
  const globalTimeoutMs = Math.max(1_000, Math.min(55_000, Math.floor(options.globalTimeoutMs ?? RECONCILIATION_GLOBAL_TIMEOUT_MS)));
  const startedAt = Date.now();
  let currentRun = initialRun;
  let previousOffset: number | null = null;
  let result: ReconciliationBatchResult = { status: "partial" };
  let batches = 0;

  while (batches < maxBatches && Date.now() - startedAt < globalTimeoutMs) {
    result = await reconcileBatch(currentRun);
    batches += 1;
    if (result.status !== "partial") return { ...result, batches, elapsedMs: Date.now() - startedAt, continuation: "completed" as const };
    const nextOffset = typeof result.nextOffset === "number" && Number.isFinite(result.nextOffset) ? result.nextOffset : null;
    if (nextOffset === null) return { ...result, batches, elapsedMs: Date.now() - startedAt, continuation: "cursor_missing" as const };
    if (previousOffset !== null && nextOffset <= previousOffset) return { ...result, batches, elapsedMs: Date.now() - startedAt, continuation: "cursor_stalled" as const };
    previousOffset = nextOffset;
    currentRun = { ...currentRun, status: "partial", details: JSON.stringify({ ...readRunDetails(currentRun.details), nextOffset }) };
  }

  return { ...result, status: "partial" as const, batches, elapsedMs: Date.now() - startedAt, continuation: Date.now() - startedAt >= globalTimeoutMs ? "global_timeout" as const : "batch_limit" as const };
}

export async function reconcileOpenApifyStoriesRuns(options: { now?: Date; limit?: number; token?: string; maxAgeMs?: number } = {}) {
  const now = options.now ?? new Date();
  const token = options.token ?? process.env.APIFY_API_TOKEN?.trim() ?? "";
  const runs = await listOpenIngestionRunsByRoutine("instagram-stories-async", options.limit ?? 2);
  const summary = { inspected: 0, pending: 0, reconciled: 0, failed: 0, runIds: [] as number[], errors: [] as string[] };
  for (const run of runs) {
    summary.inspected += 1;
    const details = readRunDetails(run.details);
    const actorRunId = typeof details.actorRunId === "string" ? details.actorRunId : (run.sourceKey ?? "").replace(/^instagram:apify:/, "");
    if (!token || !actorRunId) {
      summary.errors.push(`${run.id}:missing_apify_reference`);
      continue;
    }
    try {
      const result = await reconcileApifyStoriesRun(run, { token });
      if (result.status === "pending") {
        const ageMs = Math.max(0, now.getTime() - new Date(run.startedAt).getTime());
        if (ageMs >= (options.maxAgeMs ?? APIFY_STORIES_WATCHDOG_TTL_MS)) {
          await finishIngestionRun(run.id, {
            status: "failed",
            failedCount: 1,
            httpStatus: 504,
            onlyIfOpen: true,
            details: {
              ...details,
              provider: "apify",
              actorRunId,
              error: "ACTOR_TIMEOUT",
              kind: "watchdog_timeout",
              providerStatus: result.providerStatus,
              reconciledAt: now.toISOString(),
              reconciliation: { reason: "watchdog_timeout", timeoutExceeded: true, routine: run.routine },
            },
          });
          summary.failed += 1;
          summary.runIds.push(run.id);
        } else {
          summary.pending += 1;
        }
      } else {
        summary.reconciled += 1;
        summary.runIds.push(run.id);
        if (result.status === "failed") summary.failed += 1;
      }
    } catch (error) {
      summary.errors.push(`${run.id}:${error instanceof Error ? error.name : "reconciliation_error"}`);
    }
  }
  return summary;
}

export async function apifyStoriesWatchdogHandler(_req: Request, res: Response) {
  try {
    const result = await reconcileOpenApifyStoriesRuns({ limit: 2 });
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    console.error("[Apify watchdog] reconciliation failed", redactError(error));
    return res.status(500).json({ ok: false, error: "APIFY_WATCHDOG_FAILED" });
  }
}

export async function startAsyncApifyStoriesRun(options: { trigger?: "manual" | "automatic"; targets?: ReadonlyArray<{ username: string }> } = {}) {
  const token = process.env.APIFY_API_TOKEN?.trim();
  const baseUrl = getWebhookBaseUrl();
  if (!token) throw new Error("APIFY_API_TOKEN não configurado.");
  if (!baseUrl) throw new Error("SCHEDULED_TASK_ENDPOINT_BASE não configurado.");
  const targets = options.targets ?? INSTAGRAM_TARGETS;
  const budget = await claimApifyDailyRequest({ units: targets.length });
  if (!budget.allowed) {
    const alert = getApifyBudgetBlockAlert(budget);
    await recordOperationalAlert({ integration: "pipeline", ...alert, title: "Extração Apify bloqueada" });
    console.warn("[Apify] Dispatch ignorado por guarda de orçamento", { reason: budget.blockedReason ?? "daily_limit", dateKey: budget.dateKey, requestCount: budget.requestCount, dailyLimit: budget.dailyLimit });
    return { accepted: false as const, status: "SKIPPED" as const, reason: "budget_guard" as const, message: alert.message };
  }

  const runId = await startIngestionRun({ routine: "instagram-stories-async", sourceKey: "instagram:apify:pending" });
  if (!runId) throw new Error("Não foi possível registrar a execução assíncrona.");

  const callbackToken = randomUUID();
  const webhookUrl = `${baseUrl}/api/webhooks/apify/instagram`;
  const query = new URLSearchParams({ webhooks: encodeWebhooks(webhookUrl, callbackToken) });
  let response: globalThis.Response;
  try {
    const actorPath = encodeURIComponent(ACTOR_ID).replace(/%7E/gi, "~");
    response = await fetchWithTimeout(`https://api.apify.com/v2/acts/${actorPath}/runs?${query.toString()}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}`, "User-Agent": "WeekendVibes/1.0" },
      body: JSON.stringify(buildInstagramStoriesScraperPayload(targets)),
    });
  } catch (error) {
    const actorTimedOut = isApifyTimeoutError(error);
    await finishIngestionRun(runId, {
      status: "failed",
      failedCount: 1,
      httpStatus: 0,
      details: {
        provider: "apify",
        error: actorTimedOut ? "ACTOR_TIMEOUT" : "ACTOR_START_TRANSPORT_FAILED",
        kind: actorTimedOut ? "actor_timeout" : "collector_transport",
        message: actorTimedOut ? `Timeout de conexão com o coletor Apify após ${getApifySyncTimeoutMs()} ms.` : "Falha de transporte ao iniciar o coletor Apify.",
      },
    });
    throw new Error(actorTimedOut ? "Timeout de conexão com o coletor Apify." : "Falha de transporte ao iniciar o coletor Apify.", { cause: error });
  }
  const payload = await readJson(response);
  if (!response.ok) {
    const detail = readApifyErrorDetail(payload);
    const sessionFailure = isSessionCredentialFailure(response.status, detail);
    await finishIngestionRun(runId, {
      status: "failed",
      failedCount: 1,
      httpStatus: response.status,
      details: {
        provider: "apify",
        error: sessionFailure
          ? "SESSION_COOKIE_INVALID_OR_EXPIRED"
          : response.status === 404
            ? "APIFY_ACTOR_NOT_FOUND"
            : response.status === 400
              ? "APIFY_ACTOR_REQUEST_INVALID"
              : "ACTOR_START_FAILED",
        kind: sessionFailure ? "session_credentials" : response.status === 404 || response.status === 400 ? "actor_configuration" : "actor_start",
        status: response.status,
        ...(detail ? { providerDetail: detail } : {}),
        message: sessionFailure
          ? "Credencial de sessão do Actor ausente, inválida ou expirada; atualize o segredo autorizado."
          : response.status === 404
            ? "Actor público ou credencial não encontrada; verifique APIFY_STORIES_ACTOR_ID, APIFY_API_TOKEN e a disponibilidade do Actor na conta."
            : response.status === 400
              ? detail || "Payload do Actor ou credencial rejeitada pela Apify; verifique a configuração da integração."
              : "Apify rejeitou o disparo do Actor.",
      },
    });
    if (sessionFailure) throw Object.assign(new Error("A credencial de sessão do Actor está ausente, inválida ou expirada."), { apifyStatus: response.status });
    if (response.status === 404 || response.status === 400) throw createApifyDispatchFailure(response.status, detail);
    throw Object.assign(new Error(`Apify não aceitou o disparo assíncrono (HTTP ${response.status}).`), { apifyStatus: response.status });
  }

  const data = payload.data && typeof payload.data === "object" ? payload.data as Record<string, unknown> : {};
  const actorRunId = typeof data.id === "string" ? data.id : "";
  const datasetId = typeof data.defaultDatasetId === "string" ? data.defaultDatasetId : "";
  if (!actorRunId) {
    await finishIngestionRun(runId, { status: "failed", failedCount: 1, httpStatus: 502, details: { provider: "apify", error: "ACTOR_RUN_ID_MISSING" } });
    throw new Error("Apify não retornou o identificador da execução.");
  }

  await linkIngestionRunToApifyActor({ runId, actorRunId });
  await setIngestionRunDetails(runId, {
    provider: "apify",
    actorRunId,
    datasetId,
    callbackToken,
    status: "QUEUED",
    trigger: options.trigger ?? "automatic",
    targetCount: targets.length,
    targetUsernames: targets.map(target => target.username),
    sessionCookieConfigured: false,
    actorInputContract: "zaver-instagram-stories-highlights-v1",
  });
  return { accepted: true as const, runId, actorRunId, status: "QUEUED" as const };
}

type ProcessDatasetOptions = { maxItems?: number; offset?: number };

async function processDataset(run: Awaited<ReturnType<typeof findIngestionRunByApifyActor>>, datasetId: string, actorRunId: string, token: string, options: ProcessDatasetOptions = {}) {
  if (!run) return;
  const previousDetails = readRunDetails(run.details);
  const previousInstagram = previousDetails.instagram && typeof previousDetails.instagram === "object" ? previousDetails.instagram as Record<string, unknown> : {};
  const previousImported = Number(previousDetails.importedCount ?? previousInstagram.imported ?? (run as { importedCount?: number }).importedCount ?? 0) || 0;
  const previousFailed = Number(previousDetails.failedCount ?? previousInstagram.failedCount ?? (run as { failedCount?: number }).failedCount ?? 0) || 0;
  type DatasetResult = Awaited<ReturnType<typeof runInstagramPipeline>>;
  const aggregate: Record<string, any> = {
    dryRun: false,
    durationMs: 0,
    sourceReports: [],
    receivedPosts: 0,
    approvedPosts: 0,
    degraded: false,
    transportFailures: [],
    ocrAudit: [],
    filteredStories: [],
    manualReviewInserted: 0,
    structuredEvents: 0,
    imported: 0,
    persisted: 0,
    added: 0,
    updated: 0,
    ignored: 0,
    filtered: 0,
    duplicates: 0,
    missingCoordinates: 0,
    outOfBoundsCoordinates: 0,
    rejectedEvents: [],
    rejectionReasons: {},
    persistedEventIds: [],
    dateFilterValidation: { timezone: "America/Sao_Paulo", today: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()), structuredEvents: 0, pastEventsRejected: 0, acceptedTodayOrFuture: 0 },
  };
  const startedAt = Date.now();
  const maxItems = Number.isFinite(options.maxItems) ? Math.max(1, Math.min(DATASET_PAGE_SIZE, Math.floor(options.maxItems!))) : Number.POSITIVE_INFINITY;
  const initialOffset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;
  let nextOffset: number | null = null;
  for (let offset = initialOffset; ; offset += DATASET_PAGE_SIZE) {
    const pageLimit = Number.isFinite(maxItems) ? Math.min(DATASET_PAGE_SIZE, maxItems - (offset - initialOffset)) : DATASET_PAGE_SIZE;
    if (pageLimit <= 0) { nextOffset = offset; break; }
    const response = await fetchWithTimeout(`https://api.apify.com/v2/datasets/${encodeURIComponent(datasetId)}/items?clean=true&limit=${pageLimit}&offset=${offset}`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": "WeekendVibes/1.0" } }, DATASET_TIMEOUT_MS);
    const payload = await readJson(response);
    if (!response.ok || !Array.isArray(payload)) {
      await finishIngestionRun(run.id, { status: "failed", failedCount: 1, httpStatus: response.status || 502, details: { provider: "apify", actorRunId, error: "DATASET_READ_FAILED", status: response.status || 502, offset } });
      return { status: "failed" as const, nextOffset: null, imported: previousImported, failedCount: previousFailed + 1 };
    }
    if (payload.length === 0) break;
    const candidates = normalizeInstagramMediaPayload(payload).filter((post: InstagramPost) => post.mediaType === "story" || post.mediaType === "highlight");
    const posts: InstagramPost[] = [];
    const fingerprints: string[] = [];
    for (const post of candidates) {
      const mediaUrl = String(post.displayUrl ?? post.imageUrl ?? post.media_url ?? post.thumbnailUrl ?? "").trim();
      const providerItemId = String(post.id ?? post.shortCode ?? "").trim();
      const fingerprint = createHash("sha256")
        .update(["instagram-stories-async", providerItemId, post.ownerUsername ?? post.username ?? "", mediaUrl, post.timestamp ?? post.takenAt ?? ""].join("\u001f"))
        .digest("hex");
      const claimed = await claimApifyProcessedItem({ fingerprint, providerItemId, routine: "instagram-stories-async", mediaUrl, actorRunId });
      if (!claimed) continue;
      posts.push(post);
      fingerprints.push(fingerprint);
    }
    if (posts.length > 0) {
      try {
        const { persistDiscoverableInstagramLinks } = await import("./instagram-pipeline");
        const discoveredLinks = await persistDiscoverableInstagramLinks(posts);
        aggregate.discoveredLinks = (aggregate.discoveredLinks ?? 0) + discoveredLinks.discovered;
      } catch (error) {
        console.warn("[Apify] Could not persist discovered public links", redactError(error));
      }
      const result = await runInstagramPipeline({ storiesOnly: true, dryRun: false, postsOverride: posts });
      aggregate.receivedPosts += result.receivedPosts;
      aggregate.approvedPosts += result.approvedPosts;
      aggregate.degraded ||= result.degraded;
      aggregate.transportFailures.push(...result.transportFailures);
      aggregate.ocrAudit.push(...result.ocrAudit);
      aggregate.filteredStories.push(...(result.filteredStories ?? []));
      aggregate.manualReviewInserted += Number(result.manualReviewInserted ?? 0);
      aggregate.structuredEvents += result.structuredEvents;
      aggregate.imported += result.imported;
      aggregate.persisted += result.persisted;
      aggregate.added += result.added;
      aggregate.updated += result.updated;
      aggregate.ignored += result.ignored;
      aggregate.filtered += result.filtered;
      aggregate.duplicates += result.duplicates;
      aggregate.missingCoordinates += result.missingCoordinates;
      aggregate.outOfBoundsCoordinates += result.outOfBoundsCoordinates;
      aggregate.rejectedEvents.push(...result.rejectedEvents);
      for (const [key, value] of Object.entries(result.rejectionReasons)) aggregate.rejectionReasons[key] = (aggregate.rejectionReasons[key] ?? 0) + Number(value ?? 0);
      aggregate.persistedEventIds.push(...result.persistedEventIds);
      aggregate.sourceReports.push(...result.sourceReports);
      aggregate.dateFilterValidation.structuredEvents += result.dateFilterValidation.structuredEvents;
      aggregate.dateFilterValidation.pastEventsRejected += result.dateFilterValidation.pastEventsRejected;
      aggregate.dateFilterValidation.acceptedTodayOrFuture += result.dateFilterValidation.acceptedTodayOrFuture;
      await Promise.all(fingerprints.map(fingerprint => completeApifyProcessedItem(fingerprint)));
    }
    if (payload.length < pageLimit) break;
    if (Number.isFinite(maxItems) && payload.length >= pageLimit) { nextOffset = offset + payload.length; break; }
  }
  aggregate.durationMs = Date.now() - startedAt;
  const result = aggregate;
  const status = result.degraded || nextOffset !== null ? "partial" : "succeeded";
  const cumulativeImported = previousImported + result.imported;
  const cumulativeFailed = previousFailed + result.transportFailures.length;
  await finishIngestionRun(run.id, {
    status,
    importedCount: cumulativeImported,
    failedCount: cumulativeFailed,
    httpStatus: 200,
    counts: { read: result.receivedPosts, filtered: result.filtered, persisted: result.persisted, approved: result.approvedPosts, structured: result.structuredEvents },
    details: { provider: "apify", actorRunId, datasetId, status: nextOffset !== null ? "PARTIAL" : "COMPLETED", trigger: detailsTrigger(run.details), importedCount: cumulativeImported, failedCount: cumulativeFailed, ...(nextOffset !== null ? { nextOffset } : {}), instagram: { ...result, importedCount: cumulativeImported, failedCount: cumulativeFailed } },
  });
  return { status, nextOffset, imported: cumulativeImported, failedCount: cumulativeFailed } as const;
}

function detailsTrigger(rawDetails: string | null) {
  try {
    const value = rawDetails ? JSON.parse(rawDetails) as Record<string, unknown> : {};
    return value.trigger === "manual" ? "manual" : "automatic";
  } catch {
    return "automatic";
  }
}

export async function apifyInstagramWebhookHandler(req: Request, res: Response) {
  const resource = readResource(req.body);
  if (!resource.id) {
    console.warn("[Apify webhook] rejected callback", { reason: "run_id_missing" });
    return res.status(400).json({ ok: false, error: "APIFY_RUN_ID_MISSING" });
  }
  const run = await findIngestionRunByApifyActor(resource.id);
  if (!run) {
    console.warn("[Apify webhook] rejected callback", { reason: "run_not_found", actorRunId: resource.id });
    return res.status(404).json({ ok: false, error: "APIFY_RUN_NOT_FOUND" });
  }
  let details: Record<string, unknown> = {};
  try { details = run.details ? JSON.parse(run.details) as Record<string, unknown> : {}; } catch {
    console.error("[Apify webhook] invalid run details", { runId: run.id, actorRunId: resource.id });
    return res.status(500).json({ ok: false, error: "RUN_DETAILS_INVALID" });
  }
  const rawHeader = typeof req.header === "function" ? req.header("x-apify-signature") : req.headers?.["x-apify-signature"];
  const headerSignature = Array.isArray(rawHeader) ? rawHeader[0] ?? "" : typeof rawHeader === "string" ? rawHeader : "";
  const callbackSignature = String(details.callbackToken ?? "");
  const configuredSignature = process.env.APIFY_WEBHOOK_SECRET?.trim() || process.env.INTERNAL_CRON_SECRET?.trim() || "";
  const authenticatedBySecret = hasValidInternalCronSecret(req);
  if (!safeTokenEqual(headerSignature, callbackSignature) && !safeTokenEqual(headerSignature, configuredSignature) && !authenticatedBySecret) {
    console.warn("[Apify webhook] rejected callback", { reason: "signature_invalid", runId: run.id, actorRunId: resource.id });
    return res.status(403).json({ ok: false, error: "WEBHOOK_SIGNATURE_INVALID" });
  }
  if (run.status !== "running") return res.status(200).json({ ok: true, duplicate: true });

  const status = resource.status.toUpperCase();
  if (status !== "SUCCEEDED") {
    const actorTimedOut = status === "TIMED_OUT";
    const actorAborted = status === "ABORTED";
    const failureCode = actorTimedOut ? "ACTOR_TIMEOUT" : actorAborted ? "ACTOR_ABORTED" : "ACTOR_NOT_SUCCEEDED";
    await finishIngestionRun(run.id, { status: "failed", failedCount: 1, httpStatus: actorTimedOut ? 504 : 502, details: { provider: "apify", actorRunId: resource.id, status: status || "FAILED", error: failureCode, kind: actorTimedOut ? "actor_timeout" : actorAborted ? "actor_aborted" : "actor_failed" } });
    return res.status(202).json({ ok: true, accepted: true, status: actorTimedOut ? "TIMEOUT" : actorAborted ? "ABORTED" : "FAILED" });
  }
  const tokenValue = process.env.APIFY_API_TOKEN?.trim();
  const datasetId = resource.defaultDatasetId || String(details.datasetId ?? "");
  if (!tokenValue || !datasetId) {
    console.error("[Apify webhook] dataset reference missing", { runId: run.id, actorRunId: resource.id, hasToken: Boolean(tokenValue), hasDataset: Boolean(datasetId) });
    return res.status(500).json({ ok: false, error: "DATASET_REFERENCE_MISSING" });
  }
  void processDataset(run, datasetId, resource.id, tokenValue).catch(async error => {
    console.error("[Apify webhook] dataset worker failed", { runId: run.id, actorRunId: resource.id, error: redactError(error) });
    await finishIngestionRun(run.id, { status: "failed", failedCount: 1, httpStatus: 500, details: { provider: "apify", actorRunId: resource.id, error: "DATASET_WORKER_FAILED" } });
  });
  return res.status(202).json({ ok: true, accepted: true, status: "PROCESSING" });
}

export async function reprocessApifyStoriesRunById(runId: number) {
  const token = process.env.APIFY_API_TOKEN?.trim();
  if (!token) throw new Error("APIFY_TOKEN_MISSING");
  const run = await findIngestionRunById(runId);
  if (!run) throw new Error("INGESTION_RUN_NOT_FOUND");
  if (run.status !== "running") return { runId, status: run.status, skipped: true } as const;
  let details: Record<string, unknown> = {};
  try { details = run.details ? JSON.parse(run.details) as Record<string, unknown> : {}; } catch { throw new Error("RUN_DETAILS_INVALID"); }
  const actorRunId = typeof details.actorRunId === "string" ? details.actorRunId : (run.sourceKey ?? "").replace(/^instagram:apify:/, "");
  const datasetId = typeof details.datasetId === "string" ? details.datasetId : "";
  if (!actorRunId || !datasetId) throw new Error("DATASET_REFERENCE_MISSING");
  await processDataset(run, datasetId, actorRunId, token);
  const updated = await findIngestionRunById(runId);
  return { runId, status: updated?.status ?? "unknown", importedCount: updated?.importedCount ?? 0, failedCount: updated?.failedCount ?? 0 } as const;
}

export async function reprocessApifyStoriesDatasetHandler(req: Request, res: Response) {
  if (!hasValidInternalCronSecret(req)) return res.status(403).json({ ok: false, error: "cron-only" });
  const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
  const actorRunId = typeof body.actorRunId === "string" ? body.actorRunId.trim() : "";
  const datasetId = typeof body.datasetId === "string" ? body.datasetId.trim() : "";
  if (!actorRunId || !datasetId) return res.status(400).json({ ok: false, error: "DATASET_REFERENCE_MISSING" });
  const token = process.env.APIFY_API_TOKEN?.trim();
  if (!token) return res.status(503).json({ ok: false, error: "APIFY_TOKEN_MISSING" });
  const existing = await findIngestionRunByApifyActor(actorRunId);
  if (existing?.status === "running" || existing?.status === "partial") {
    try {
      const result = await reconcileApifyStoriesInBatches(existing, currentRun => {
        const currentDetails = readRunDetails(currentRun.details);
        const offset = typeof currentDetails.nextOffset === "number" && Number.isFinite(currentDetails.nextOffset) ? currentDetails.nextOffset : 0;
        return reconcileApifyStoriesRun(currentRun, {
          processDatasetImpl: (run, currentDatasetId, currentActorRunId, currentToken) => processDataset(run, currentDatasetId, currentActorRunId, currentToken, { maxItems: RECONCILIATION_BATCH_SIZE, offset }),
        }) as Promise<ReconciliationBatchResult>;
      });
      const completed = result.status === "succeeded" || result.status === "failed";
      return res.status(completed ? 200 : 202).json({ ok: true, accepted: true, duplicate: true, runId: existing.id, status: completed ? result.status.toUpperCase() : "RECONCILING", result });
    } catch (error) {
      console.error("[Apify reprocess] existing run reconciliation failed", { runId: existing.id, actorRunId, error: redactError(error) });
      return res.status(502).json({ ok: false, error: "APIFY_RECONCILIATION_FAILED", runId: existing.id });
    }
  }
  const runId = await startIngestionRun({ routine: "instagram-stories-reprocess", sourceKey: `instagram:apify:${actorRunId}` });
  if (!runId) return res.status(500).json({ ok: false, error: "INGESTION_RUN_CREATE_FAILED" });
  await setIngestionRunDetails(runId, { provider: "apify", actorRunId, datasetId, status: "PROCESSING", trigger: "manual-reprocess" });
  const run = await findIngestionRunById(runId);
  if (!run) return res.status(500).json({ ok: false, error: "INGESTION_RUN_LOOKUP_FAILED" });
  void processDataset(run, datasetId, actorRunId, token).catch(async error => {
    console.error("[Apify reprocess] dataset worker failed", { runId, actorRunId, error: redactError(error) });
    await finishIngestionRun(runId, { status: "failed", failedCount: 1, httpStatus: 500, details: { provider: "apify", actorRunId, datasetId, error: "DATASET_WORKER_FAILED" } });
  });
  return res.status(202).json({ ok: true, accepted: true, runId, actorRunId, datasetId, status: "PROCESSING" });
}

export async function asyncIngestInstagramHandler(req: Request, res: Response) {
  try {
    const scheduled = await startAsyncApifyStoriesRun({ trigger: "automatic" });
    if (!scheduled.accepted) {
      return res.status(200).json({ ok: true, accepted: false, status: "SKIPPED", reason: scheduled.reason, message: scheduled.message });
    }
    return res.status(200).json({ ok: true, accepted: true, runId: scheduled.runId, actorRunId: scheduled.actorRunId, status: scheduled.status });
  } catch (error) {
    console.error("[Instagram async] Actor dispatch failed", redactError(error));
    const message = error instanceof Error ? error.message : "";
    if (/limite diário|kill switch|orçamento persistido/i.test(message)) {
      return res.status(200).json({ ok: true, accepted: false, status: "SKIPPED", reason: "budget_guard" });
    }
    const providerFailure = getApifyDispatchFailure(error);
    if (providerFailure) return res.status(providerFailure.status).json({ ok: false, ...providerFailure });
    return res.status(502).json({ ok: false, error: "APIFY_DISPATCH_FAILED", message: "A execução foi recusada pelo provedor ou não pôde ser agendada." });
  }
}

export function readApifyWebhookResourceForTest(body: unknown) { return readResource(body); }
export function compareApifyWebhookTokenForTest(actual: unknown, expected: unknown) { return safeTokenEqual(actual, expected); }
