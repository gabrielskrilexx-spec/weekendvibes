import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  archivePastEvents: vi.fn().mockResolvedValue(0),
  archiveExpiredSoldOutEvents: vi.fn().mockResolvedValue(4),
  deactivateExpiredSources: vi.fn().mockResolvedValue({ deactivatedCount: 0, sourceKeys: [] }),
  runIngestionPipeline: vi.fn().mockResolvedValue({ imported: 2 }),
  runInstagramPipeline: vi.fn().mockResolvedValue({ imported: 1 }),
  startIngestionRun: vi.fn().mockResolvedValue(123),
  finishIngestionRun: vi.fn().mockResolvedValue(undefined),
  reconcileStaleIngestionRuns: vi.fn().mockResolvedValue({ reconciledCount: 0, runIds: [] }),
  processPendingGeocoding: vi.fn().mockResolvedValue({ processed: 0, succeeded: 0, failed: 0, pending: 0 }),
}));

vi.mock("./db", () => ({ archivePastEvents: mocks.archivePastEvents, archiveExpiredSoldOutEvents: mocks.archiveExpiredSoldOutEvents, deactivateExpiredSources: mocks.deactivateExpiredSources }));
vi.mock("./ingestion", () => ({ runIngestionPipeline: mocks.runIngestionPipeline }));
vi.mock("./instagram-pipeline", () => ({ runInstagramPipeline: mocks.runInstagramPipeline, isGracefullyDegradedMetaFailure: vi.fn().mockReturnValue(false), getMetaFailureStatus: vi.fn().mockReturnValue(null) }));
vi.mock("./ingestion-reports", () => ({ startIngestionRun: mocks.startIngestionRun, finishIngestionRun: mocks.finishIngestionRun, reconcileStaleIngestionRuns: mocks.reconcileStaleIngestionRuns }));
vi.mock("./geocoding", () => ({ processPendingGeocoding: mocks.processPendingGeocoding }));

import { AGENDA_ROUTINE_COMPOSITION, buildAutomationSourceSummariesForTest, buildIngestionExecutiveSummaryForTest, getFullAgendaSoftDeadlineMs, normalizeTrackedStepResultForTest, runFullAgendaRoutine, runInstagramAgendaStep, runPublicAgendaStep, runScheduledWithRetriesForTest, isRetryableAgendaErrorForTest, getInstagramAgendaTimeoutMs, getPublicAgendaTimeoutMs, isIsolatedUrl503WarningForTest } from "./agenda-routine";

describe("agenda routine composition", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("CRITICAL_ALERT_WEBHOOK_URL", ""); });
  afterEach(() => vi.unstubAllEnvs());

  it("normaliza o resultado aninhado da fonte pública para persistência operacional", () => {
    expect(normalizeTrackedStepResultForTest({ archived: 0, result: { read: 60, filtered: 58, persisted: 1, duplicates: 1 } })).toEqual({ read: 60, filtered: 58, persisted: 1, duplicates: 1 });
    expect(normalizeTrackedStepResultForTest({ read: 3, filtered: 2, persisted: 1 })).toEqual({ read: 3, filtered: 2, persisted: 1 });
  });

  it("persiste como partial quando filtered excede read, preservando a divergência", async () => {
    mocks.runIngestionPipeline.mockResolvedValueOnce({ read: 108, filtered: 111, persisted: 0 });
    await runPublicAgendaStep({ track: true });
    expect(mocks.finishIngestionRun).toHaveBeenCalledWith(123, expect.objectContaining({
      status: "partial",
      counts: expect.objectContaining({ read: 108, filtered: 108 }),
      details: expect.objectContaining({
        reconciliation: expect.objectContaining({ consistent: false, issues: expect.arrayContaining(["filtered_exceeds_read"]) }),
      }),
    }));
  });

  it("não soma rejeições pré-leitura ao filtered explícito do pipeline público", async () => {
    mocks.runIngestionPipeline.mockResolvedValueOnce({
      read: 37,
      filtered: 35,
      persisted: 1,
      duplicates: 1,
      filteredByReason: { outsideTargetVenue: 35 },
    });
    await runPublicAgendaStep({ track: true });
    expect(mocks.finishIngestionRun).toHaveBeenCalledWith(123, expect.objectContaining({
      status: "succeeded",
      counts: { read: 37, filtered: 35, persisted: 1 },
      details: expect.objectContaining({
        reconciliation: expect.objectContaining({ consistent: true, issues: [] }),
      }),
    }));
  });

  it("soma todos os motivos de rejeição no resumo da fonte", () => {
    expect(buildAutomationSourceSummariesForTest([{
      sourceKey: "public",
      result: {
        read: 109,
        persisted: 0,
        sourceReports: [{ sourceKey: "public", read: 109, persistable: 0, rejectionReasons: { past_event: 103, duplicate: 6 } }],
      },
    }])).toEqual([{ sourceKey: "public", read: 109, added: 0, updated: 0, ignored: 109, errors: [] }]);
  });

  it("trata 503 de uma URL individual como aviso sem rebaixar a fonte", () => {
    expect(isIsolatedUrl503WarningForTest({ read: 8, errors: [{ status: 503 }] })).toBe(true);
    expect(buildAutomationSourceSummariesForTest([{
      sourceKey: "public",
      result: { read: 8, persisted: 7, sourceReports: [{ sourceKey: "public:ingresse", read: 8, added: 7, errors: [{ status: 503, message: "HTTP 503" }] }] },
    }])).toEqual([{ sourceKey: "public:ingresse", read: 8, added: 7, updated: 0, ignored: 0, errors: [] }]);
  });

  it("compõe o fluxo completo manual com arquivamento único e as duas fontes", async () => {
    const result = await runFullAgendaRoutine({ trigger: "manual" });
    expect(result).toEqual(expect.objectContaining({ archived: 4, publicSources: { imported: 2 }, instagram: { imported: 1 }, status: "succeeded", errors: [], automationSummary: expect.objectContaining({ routine: "full-agenda", status: "succeeded", added: 3 }) }));
    expect(mocks.archiveExpiredSoldOutEvents).toHaveBeenCalledTimes(1);
    expect(mocks.archivePastEvents).toHaveBeenCalledTimes(1);
    expect(mocks.runIngestionPipeline).toHaveBeenCalledTimes(1);
    expect(mocks.runInstagramPipeline).toHaveBeenCalledTimes(1);
  });

  it("emite progresso por fase e por fonte durante a rotina completa", async () => {
    const updates: Array<{ phase: string; step: number; sourceKey?: string; sourceStatus?: string }> = [];
    await runFullAgendaRoutine({ trigger: "manual", onProgress: update => updates.push({ phase: update.phase, step: update.step, sourceKey: update.sourceKey, sourceStatus: update.sourceStatus }) });
    expect(updates[0]).toMatchObject({ phase: "starting", step: 0 });
    expect(updates.some(update => update.phase === "archiving" && update.step === 1)).toBe(true);
    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "public", sourceStatus: "running" }),
      expect.objectContaining({ sourceKey: "public", sourceStatus: "succeeded" }),
      expect.objectContaining({ sourceKey: "instagram", sourceStatus: "running" }),
      expect.objectContaining({ sourceKey: "instagram", sourceStatus: "succeeded" }),
      expect.objectContaining({ phase: "finalizing", step: 3 }),
      expect.objectContaining({ phase: "completed", step: 4 }),
    ]));
  });

  it("mantém as pernas pública e Instagram disponíveis para os callbacks agendados", async () => {
    await runPublicAgendaStep();
    await runInstagramAgendaStep();
    expect(mocks.archiveExpiredSoldOutEvents).toHaveBeenCalledTimes(2);
    expect(mocks.archivePastEvents).toHaveBeenCalledTimes(2);
    expect(mocks.deactivateExpiredSources).toHaveBeenCalledTimes(1);
    expect(mocks.runIngestionPipeline).toHaveBeenCalledTimes(1);
    expect(mocks.runInstagramPipeline).toHaveBeenCalledTimes(1);
    expect(AGENDA_ROUTINE_COMPOSITION).toEqual(["archivePastEvents", "archiveExpiredSoldOutEvents", "deactivateExpiredSources", "runIngestionPipeline", "runInstagramPipeline"]);
  });

  it("continua a coleta pública mesmo se a limpeza prévia de fontes expiradas falhar", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.deactivateExpiredSources.mockRejectedValueOnce(new Error("temporary database query failure"));
    try {
      await expect(runPublicAgendaStep({ track: false })).resolves.toEqual(expect.objectContaining({ result: { imported: 2 } }));
      expect(mocks.deactivateExpiredSources).toHaveBeenCalledOnce();
      expect(mocks.runIngestionPipeline).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("continuing public ingestion"), "temporary database query failure");
    } finally {
      warning.mockRestore();
    }
  });

  it("converte falha de transporte do Instagram em fallback mock no preview", async () => {
    vi.stubEnv("NODE_ENV", "development");
    mocks.runInstagramPipeline.mockRejectedValueOnce(new Error("ECONNREFUSED: sandbox proxy"));
    const result = await runInstagramAgendaStep({ runId: 987, trigger: "manual" });
    expect(result).toEqual(expect.objectContaining({ previewMock: true, sandboxRestricted: true, status: "SANDBOX_RESTRICTED", imported: 0 }));
    expect(mocks.finishIngestionRun).toHaveBeenCalledWith(987, expect.objectContaining({ status: "succeeded", httpStatus: 200, details: expect.objectContaining({ error: "SANDBOX_RESTRICTED" }) }));
  });

  it("finaliza o run pré-criado pelo ACK manual com trigger manual", async () => {
    await runInstagramAgendaStep({ runId: 987, trigger: "manual" });
    expect(mocks.startIngestionRun).not.toHaveBeenCalled();
    expect(mocks.finishIngestionRun).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ routine: "instagram-agenda", sourceKey: "instagram", details: expect.objectContaining({ trigger: "manual" }) }));
  });

  it("repete falhas temporárias agendadas com backoff progressivo e registra o histórico sanitizado", async () => {
    const state = { history: [] as Array<{ attempt: number; startedAt: string; failedAt: string; reason: string; httpStatus: number | null }> };
    let calls = 0;
    const result = await runScheduledWithRetriesForTest(async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("upstream timeout"), { status: 503 });
      return { ok: true };
    }, true, state, 0);
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(3);
    expect(state.history).toHaveLength(2);
    expect(state.history[0]).toEqual(expect.objectContaining({ attempt: 1, reason: "upstream timeout", httpStatus: 503 }));
    expect(state.history[1]).toEqual(expect.objectContaining({ attempt: 2, httpStatus: 503 }));
  });

  it("limita o timeout da etapa Instagram a uma faixa configurável de até 30 segundos", () => {
    vi.stubEnv("INSTAGRAM_AGENDA_TIMEOUT_MS", "30000");
    expect(getInstagramAgendaTimeoutMs()).toBe(30_000);
    vi.stubEnv("INSTAGRAM_AGENDA_TIMEOUT_MS", "500");
    expect(getInstagramAgendaTimeoutMs()).toBe(1_000);
  });

  it("permite janela maior apenas para execução manual, limitada a 50 s", () => {
    vi.stubEnv("MANUAL_INSTAGRAM_AGENDA_TIMEOUT_MS", "");
    vi.stubEnv("INSTAGRAM_AGENDA_TIMEOUT_MS", "500");
    expect(getInstagramAgendaTimeoutMs("manual")).toBe(50_000);
    vi.stubEnv("MANUAL_INSTAGRAM_AGENDA_TIMEOUT_MS", "70000");
    expect(getInstagramAgendaTimeoutMs("manual")).toBe(50_000);
    expect(getInstagramAgendaTimeoutMs("scheduled")).toBe(1_000);
  });

  it("limita o orçamento da etapa pública para finalizar parcialmente antes do timeout serverless", () => {
    vi.stubEnv("PUBLIC_AGENDA_TIMEOUT_MS", "45000");
    expect(getPublicAgendaTimeoutMs()).toBe(45_000);
    vi.stubEnv("PUBLIC_AGENDA_TIMEOUT_MS", "1000");
    expect(getPublicAgendaTimeoutMs()).toBe(5_000);
  });

  it("permite janela de 45 s para fontes públicas manuais sem alterar o cron", () => {
    vi.stubEnv("PUBLIC_AGENDA_TIMEOUT_MS", "25000");
    vi.stubEnv("MANUAL_PUBLIC_AGENDA_TIMEOUT_MS", "");
    expect(getPublicAgendaTimeoutMs("scheduled")).toBe(25_000);
    expect(getPublicAgendaTimeoutMs("manual")).toBe(45_000);
    vi.stubEnv("MANUAL_PUBLIC_AGENDA_TIMEOUT_MS", "70000");
    expect(getPublicAgendaTimeoutMs("manual")).toBe(45_000);
  });

  it("mantém o orçamento global padrão em 48 s e limita configurações entre 15 e 50 s", () => {
    vi.stubEnv("MANUAL_FULL_AGENDA_SOFT_DEADLINE_MS", "");
    vi.stubEnv("FULL_AGENDA_SOFT_DEADLINE_MS", "");
    expect(getFullAgendaSoftDeadlineMs("manual")).toBe(48_000);
    vi.stubEnv("MANUAL_FULL_AGENDA_SOFT_DEADLINE_MS", "1000");
    expect(getFullAgendaSoftDeadlineMs("manual")).toBe(15_000);
    vi.stubEnv("MANUAL_FULL_AGENDA_SOFT_DEADLINE_MS", "70000");
    expect(getFullAgendaSoftDeadlineMs("manual")).toBe(50_000);
  });

  it("classifica como partial falhas ocorridas sob o soft deadline", () => {
    expect(buildIngestionExecutiveSummaryForTest({
      routine: "full-agenda",
      startedAt: "2026-12-16T10:00:00.000Z",
      finishedAt: "2026-12-16T10:00:48.000Z",
      softDeadline: true,
      steps: [{ sourceKey: "instagram", error: new Error("deadline exceeded") }],
    })).toMatchObject({ status: "partial", errors: [{ sourceKey: "instagram" }] });
  });

  it("não repete erro 4xx nem execução manual", async () => {
    expect(isRetryableAgendaErrorForTest(Object.assign(new Error("permission denied"), { status: 403 }))).toBe(false);
    const state = { history: [] as Array<{ attempt: number; startedAt: string; failedAt: string; reason: string; httpStatus: number | null }> };
    await expect(runScheduledWithRetriesForTest(async () => { throw new Error("network timeout"); }, false, state, 0)).rejects.toThrow("network timeout");
    expect(state.history).toHaveLength(0);
  });
});
