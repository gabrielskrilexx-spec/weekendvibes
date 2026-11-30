import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  archivePastEvents: vi.fn().mockResolvedValue(0),
  archiveExpiredSoldOutEvents: vi.fn().mockResolvedValue(0),
  deactivateExpiredSources: vi.fn().mockResolvedValue({ deactivatedCount: 0, sourceKeys: [] }),
  runIngestionPipeline: vi.fn().mockResolvedValue({ imported: 2 }),
  runInstagramPipeline: vi.fn().mockResolvedValue({ imported: 1 }),
  listHeartbeatJobs: vi.fn(),
  getDb: vi.fn().mockResolvedValue(null),
  acquireIngestionLease: vi.fn().mockResolvedValue({ acquired: true, holderId: "holder-1" }),
  releaseIngestionLease: vi.fn().mockResolvedValue(true),
  startIngestionRun: vi.fn().mockResolvedValue(9001),
  finishIngestionRun: vi.fn().mockResolvedValue(undefined),
  reconcileStaleIngestionRuns: vi.fn().mockResolvedValue({ reconciledCount: 0, runIds: [] }),
}));

vi.mock("./db", () => ({ archivePastEvents: mocks.archivePastEvents, archiveExpiredSoldOutEvents: mocks.archiveExpiredSoldOutEvents, deactivateExpiredSources: mocks.deactivateExpiredSources, recordOperationalAlert: vi.fn(), getDb: mocks.getDb, acquireIngestionLease: mocks.acquireIngestionLease, releaseIngestionLease: mocks.releaseIngestionLease }));
vi.mock("./ingestion", () => ({ runIngestionPipeline: mocks.runIngestionPipeline }));
vi.mock("./instagram-pipeline", () => ({ InstagramIntegrationFailure: class InstagramIntegrationFailure extends Error {}, runInstagramPipeline: mocks.runInstagramPipeline }));
vi.mock("./_core/notification", () => ({ notifyOwner: vi.fn() }));
vi.mock("./ingestion-failure-alerts", () => ({ notifyIngestionSummary: vi.fn().mockResolvedValue({ sent: false, skipped: true }) }));
vi.mock("./_core/heartbeat", () => ({ listHeartbeatJobs: mocks.listHeartbeatJobs }));
vi.mock("./ingestion-reports", () => ({ startIngestionRun: mocks.startIngestionRun, finishIngestionRun: mocks.finishIngestionRun, reconcileStaleIngestionRuns: mocks.reconcileStaleIngestionRuns }));

import { DRY_RUN_SOURCE_TIMEOUT_MS, getInstagramManualConfigIssue, getNextWednesdayExecution, getWednesdayRoutineStatus, runWednesdayRoutineNow, queueWednesdayRoutineNow, withChunkTimeout } from "./manual-ingestion";

describe("manual Instagram configuration", () => {
  const original = {
    apify: process.env.APIFY_API_TOKEN,
    metaToken: process.env.META_INSTAGRAM_TOKEN,
    metaAccount: process.env.META_INSTAGRAM_ACCOUNT_ID,
  };

  afterEach(() => {
    if (original.apify === undefined) delete process.env.APIFY_API_TOKEN; else process.env.APIFY_API_TOKEN = original.apify;
    if (original.metaToken === undefined) delete process.env.META_INSTAGRAM_TOKEN; else process.env.META_INSTAGRAM_TOKEN = original.metaToken;
    if (original.metaAccount === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID; else process.env.META_INSTAGRAM_ACCOUNT_ID = original.metaAccount;
  });

  it("retorna diagnóstico sanitizado quando o token da Apify está ausente para Stories", () => {
    delete process.env.APIFY_API_TOKEN;
    expect(getInstagramManualConfigIssue({ storiesOnly: true })).toEqual({ code: "APIFY_TOKEN_MISSING", message: "Token da Apify não configurado para a rotina de Stories." });
  });

  it("exige Meta token e account id para a rotina Instagram completa", () => {
    delete process.env.META_INSTAGRAM_TOKEN;
    delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    expect(getInstagramManualConfigIssue()).toEqual({ code: "META_TOKEN_MISSING", message: "Token da integração Instagram não configurado." });
    process.env.META_INSTAGRAM_TOKEN = "meta-token";
    expect(getInstagramManualConfigIssue()).toEqual({ code: "META_ACCOUNT_ID_MISSING", message: "Identificador da conta Instagram não configurado." });
  });
});

describe("chunk timeout", () => {
  it("usa 20 segundos por fonte no Dry-run e informa o timeout efetivo", async () => {
    expect(DRY_RUN_SOURCE_TIMEOUT_MS).toBe(20_000);
    await expect(withChunkTimeout(new Promise(resolve => setTimeout(resolve, 50)), 5)).rejects.toThrow("Tempo limite de 1 segundo excedido");
  });

  it("falha rápido quando uma fonte excede o limite configurado", async () => {
    await expect(withChunkTimeout(new Promise(resolve => setTimeout(resolve, 50)), 5)).rejects.toThrow("Tempo limite de 1 segundo excedido");
  });
});

describe("manual Wednesday routine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDb.mockResolvedValue({ select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ orderBy: vi.fn(() => ({ limit: vi.fn().mockResolvedValue([]) })) })) })) })) });
    mocks.listHeartbeatJobs.mockResolvedValue({ total: 1, actorUserId: "owner", jobs: [{ taskUid: "runtime-uid", name: "qualquer nome", description: "Agenda semanal", cronExpression: "0 0 10 * * 3", isEnable: true, timezone: "America/Sao_Paulo", runMode: "full_auto", nextExecutionAt: "2026-08-19T13:00:00.000Z", lastExecutedAt: "2026-08-12T15:04:27.093Z" }] });
  });
  it("calcula a próxima quarta às 10h no fuso de São Paulo", async () => {
    expect(getNextWednesdayExecution(new Date("2026-08-12T15:00:00.000Z"))).toBe("2026-08-19T13:00:00.000Z");
    const status = await getWednesdayRoutineStatus(new Date("2026-08-12T15:00:00.000Z"));
    expect(status.cron).toBe("0 0 10 * * 3");
    expect(status.timezone).toBe("America/Sao_Paulo");
    expect(status.runMode).toBe("full_auto");
    expect(status.nextExecutionAt).toBe("2026-08-19T13:00:00.000Z");
    expect(status.lastExecutedAt).toBe("2026-08-12T15:04:27.093Z");
    expect(status.source).toBe("heartbeat");
  });
  it("retorna metadata indisponível quando nenhum job estruturado corresponde à rotina", async () => {
    mocks.listHeartbeatJobs.mockResolvedValue({ total: 1, actorUserId: "owner", jobs: [{ cronExpression: "0 0 10 * * 3", isEnable: true, timezone: "America/Sao_Paulo", runMode: "manual" }] });
    const now = new Date("2026-08-12T15:00:00.000Z");
    const status = await getWednesdayRoutineStatus(now);
    expect(status.source).toBe("metadata-unavailable");
    expect(status.nextExecutionAt).toBe(getNextWednesdayExecution(now));
    expect(status.timezone).toBe("America/Sao_Paulo");
    expect(status.runMode).toBe("manual/legado");
  });

  it("usa lease persistido para impedir duas coletas concorrentes", async () => {
    mocks.acquireIngestionLease.mockResolvedValueOnce({ acquired: true, holderId: "holder-1" }).mockResolvedValueOnce({ acquired: false, holderId: null });
    const first = runWednesdayRoutineNow();
    const second = runWednesdayRoutineNow();
    await expect(second).rejects.toThrow("execução manual em andamento");
    await first;
    expect(mocks.archiveExpiredSoldOutEvents).toHaveBeenCalledTimes(1);
    expect(mocks.deactivateExpiredSources).toHaveBeenCalledTimes(1);
    expect(mocks.runIngestionPipeline).toHaveBeenCalledTimes(1);
    expect(mocks.runInstagramPipeline).toHaveBeenCalledTimes(1);
    expect(mocks.archiveExpiredSoldOutEvents.mock.invocationCallOrder[0]).toBeLessThan(mocks.deactivateExpiredSources.mock.invocationCallOrder[0]);
    expect(mocks.deactivateExpiredSources.mock.invocationCallOrder[0]).toBeLessThan(mocks.runIngestionPipeline.mock.invocationCallOrder[0]);
  });

  it("retorna ACK com runId antes da conclusão da rotina background", async () => {
    mocks.archiveExpiredSoldOutEvents.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(0), 30)));
    const accepted = await queueWednesdayRoutineNow();
    expect(accepted).toMatchObject({ accepted: true, runId: 9001 });
    expect(await getWednesdayRoutineStatus()).toMatchObject({ isRunning: true, progress: { runId: 9001, isRunning: true } });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mocks.finishIngestionRun).toHaveBeenCalledWith(9001, expect.objectContaining({ routine: "manual-agenda" }));
    expect(mocks.releaseIngestionLease).toHaveBeenCalledWith("manual-agenda", "holder-1");
  });

  it("propaga forceApifyAll pela rotina enfileirada até o pipeline Instagram", async () => {
    mocks.archiveExpiredSoldOutEvents.mockResolvedValue(0);
    const accepted = await queueWednesdayRoutineNow({ forceApifyAll: true });
    expect(accepted).toMatchObject({ accepted: true, runId: 9001 });
    await vi.waitFor(() => expect(mocks.runInstagramPipeline).toHaveBeenCalledWith(expect.objectContaining({ forceApifyAll: true })));
  });

  it("expõe progresso consultável durante a execução manual e marca a conclusão", async () => {
    mocks.archiveExpiredSoldOutEvents.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(0), 20)));
    const running = runWednesdayRoutineNow();
    await new Promise(resolve => setTimeout(resolve, 0));
    const during = await getWednesdayRoutineStatus();
    expect(during.isRunning).toBe(true);
    expect(during.progress.isRunning).toBe(true);
    expect(during.progress.phase).toBe("archiving");
    expect(during.progress.totalSteps).toBe(4);
    await running;
    const after = await getWednesdayRoutineStatus();
    expect(after.isRunning).toBe(false);
    expect(after.progress.isRunning).toBe(false);
    expect(after.progress.step).toBe(4);
    expect(after.progress.phase).toBe("completed");
  });

  it("persiste um ingestionRuns manual com trigger e metadados agregados", async () => {
    mocks.runInstagramPipeline.mockResolvedValue({ persisted: 3, receivedPosts: 7, structuredEvents: 3, persistedEventIds: [11, 12, 13], dateFilterValidation: { referenceDate: "2026-08-20", allEventsOnOrAfterReference: true } });
    const result = await runWednesdayRoutineNow();
    expect(result.instagram).toMatchObject({ persisted: 3 });
    expect(mocks.startIngestionRun).toHaveBeenCalledWith({ routine: "manual-agenda", sourceKey: "manual" });
    expect(mocks.finishIngestionRun).toHaveBeenCalledWith(9001, expect.objectContaining({
      routine: "manual-agenda",
      sourceKey: "manual",
      status: "succeeded",
      importedCount: 5,
      details: expect.objectContaining({ trigger: "manual", instagram: expect.objectContaining({ persistedEventIds: [11, 12, 13] }) }),
    }));
  });

  it("propaga forceApifyAll até a pipeline Instagram na execução manual", async () => {
    await runWednesdayRoutineNow({ forceApifyAll: true });
    expect(mocks.runInstagramPipeline).toHaveBeenCalledWith(expect.objectContaining({ forceApifyAll: true, trigger: "manual" }));
  });
});
