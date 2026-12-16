import { beforeEach, describe, expect, it, vi } from "vitest";
import { appRouter } from "./routers";
import { getWednesdayRoutineStatus, runWednesdayRoutineNow, queueWednesdayRoutineNow, runIngestionSourceChunk } from "./manual-ingestion";
import { getDb } from "./db";
import { setSandboxMocksAllowed } from "./ingestion-preview-settings";
import { reprocessIngestionSource } from "./ingestion-reports";

const ingestionMocks = vi.hoisted(() => ({ reprocessIngestionSource: vi.fn().mockResolvedValue({ ok: true, sourceKey: "instagram", routine: "instagram-agenda", imported: 0, counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 }, degraded: false, accepted: true, runId: 9003, error: null }) }));
vi.mock("./ingestion-reports", async importOriginal => ({ ...(await importOriginal<typeof import("./ingestion-reports")>()), reprocessIngestionSource: ingestionMocks.reprocessIngestionSource }));

vi.mock("./db", async importOriginal => ({ ...(await importOriginal<typeof import("./db")>()), getDb: vi.fn() }));

vi.mock("./manual-ingestion", () => ({
  getWednesdayRoutineStatus: vi.fn(() => ({ enabled: true, runMode: "full_auto", timezone: "America/Sao_Paulo", cron: "0 0 10 * * 3", nextExecutionAt: "2026-08-19T13:00:00.000Z", isRunning: false, recentRuns: [{ id: 77, filteredStories: [{ id: "story-1", username: "meulugar.bar", mediaOrigin: "story", imageUrl: "https://example.com/story.png", sourceUrl: "https://instagram.com/meulugar.bar", postedAt: new Date("2026-08-29T01:00:00.000Z"), expiresAt: null, ocrText: "Rolê hoje", rawText: "Rolê hoje", reasons: ["sem data"], status: "approved", approvedBy: "admin-open-id", approvedAt: new Date("2026-08-29T02:00:00.000Z") }, { id: "story-2", username: "outra-fonte", mediaOrigin: "highlight", imageUrl: "https://example.com/highlight.png", sourceUrl: "https://instagram.com/outra-fonte", postedAt: null, expiresAt: null, ocrText: "", rawText: "", reasons: ["baixa confiança"], status: "pending" }] }] })),
  runWednesdayRoutineNow: vi.fn().mockResolvedValue({ archived: 0, publicSources: { imported: 2 }, instagram: { imported: 1 }, startedAt: "2026-08-12T13:00:00.000Z", finishedAt: "2026-08-12T13:00:02.000Z" }),
  queueWednesdayRoutineNow: vi.fn().mockResolvedValue({ accepted: true, runId: 9002, startedAt: "2026-08-12T13:00:00.000Z" }),
  runIngestionSourceChunk: vi.fn().mockResolvedValue({ sourceKey: "instagram", dryRun: false, result: { sourceReports: [{ read: 1, errors: [] }], sandboxRestricted: true, previewMock: true, degraded: false } }),
  getInstagramManualConfigIssue: vi.fn(({ storiesOnly }: { storiesOnly?: boolean } = {}) => storiesOnly && !process.env.APIFY_API_TOKEN?.trim() ? { code: "APIFY_TOKEN_MISSING", message: "Token da Apify não configurado para a rotina de Stories." } : null),
}));

const context = (role: "admin" | "user") => ({
  user: { id: 1, openId: "routine-test", name: "Routine Test", email: null, loginMethod: null, role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
  req: { protocol: "https", headers: {} } as any,
  res: {} as any,
});

describe("adminRoutine tRPC contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ingestionMocks.reprocessIngestionSource.mockReset().mockResolvedValue({ ok: true, sourceKey: "instagram", routine: "instagram-agenda", imported: 0, counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 }, degraded: false, accepted: true, runId: 9003, error: null });
  });
  it("retorna o status da rotina para administradores", async () => {
    const result = await appRouter.createCaller(context("admin")).adminRoutine.status();
    expect(result.nextExecutionAt).toBe("2026-08-19T13:00:00.000Z");
    expect(getWednesdayRoutineStatus).toHaveBeenCalled();
  });
  it("encaminha o disparo manual somente para administradores", async () => {
    const result = await appRouter.createCaller(context("admin")).adminRoutine.runNow();
    expect(result).toEqual({ ok: true, accepted: true, runId: 9002, startedAt: "2026-08-12T13:00:00.000Z", status: "running" });
    expect(queueWednesdayRoutineNow).toHaveBeenCalledTimes(1);
    expect(runWednesdayRoutineNow).not.toHaveBeenCalled();
  });
  it("valida o retorno succeeded da varredura por fonte via createCaller", async () => {
    vi.mocked(runIngestionSourceChunk).mockResolvedValueOnce({
      sourceKey: "public:agenda",
      dryRun: false,
      result: { sourceReports: [{ read: 4, added: 2, updated: 0, ignored: 2, errors: [] }] },
    });
    const result = await appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "public:agenda", dryRun: false });
    expect(result).toMatchObject({ ok: true, sourceKey: "public:agenda", status: "succeeded", read: 4, added: 2, ignored: 2 });
  });
  it("valida partial quando o soft deadline deixa erro sanitizado no retorno", async () => {
    vi.mocked(runIngestionSourceChunk).mockResolvedValueOnce({
      sourceKey: "public:agenda",
      dryRun: false,
      result: { sourceReports: [{ read: 4, added: 1, updated: 0, ignored: 2, errors: [{ message: "Orçamento global de tempo excedido para public-agenda." }] }], status: "PARTIAL" },
    });
    const result = await appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "public:agenda", dryRun: false });
    expect(result).toMatchObject({ ok: true, sourceKey: "public:agenda", status: "partial", read: 4, added: 1, errors: ["Orçamento global de tempo excedido para public-agenda."] });
  });
  it("aceita telemetria completa de Ticket360 e Gandaya sem falha de output", async () => {
    vi.mocked(runIngestionSourceChunk).mockResolvedValueOnce({
      sourceKey: "public:ticket360",
      dryRun: false,
      result: {
        imported: 2,
        read: 18,
        persisted: 2,
        added: 2,
        updated: 0,
        ignored: 16,
        sourceReports: [
          { sourceKey: "public:ticket360", read: 10, added: 1, updated: 0, ignored: 9, errors: [], discovery: { discovered: 18, preFiltered: 6, enriched: 12, truncated: false } },
          { sourceKey: "public:gandaya", read: 8, added: 1, updated: 0, ignored: 7, errors: [], discovery: { discovered: 8, preFiltered: 2, enriched: 6, truncated: true, pageCount: 7 } },
        ],
        softDeadline: true,
        retryHistory: [{ attempt: 1, status: 503, reason: "upstream temporary failure" }],
      },
    });
    const result = await appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "public:ticket360", dryRun: false });
    expect(result).toMatchObject({ ok: true, sourceKey: "public:ticket360", status: "succeeded", read: 10, added: 1 });
  });
  it("propaga falha da fila manual como erro tRPC sanitizado", async () => {
    vi.mocked(queueWednesdayRoutineNow).mockRejectedValueOnce(new Error("Database unavailable: connection timeout"));
    await expect(appRouter.createCaller(context("admin")).adminRoutine.runNow()).rejects.toThrow("O serviço está temporariamente indisponível. Tente novamente.");
  });
  it("reconhece disparo manual Instagram como job background persistido", async () => {
    const originalToken = process.env.META_INSTAGRAM_TOKEN;
    const originalAccount = process.env.META_INSTAGRAM_ACCOUNT_ID;
    process.env.META_INSTAGRAM_TOKEN = "test-token";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "test-account";
    setSandboxMocksAllowed(false);
    try {
      const result = await appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "instagram", dryRun: false });
      expect(result).toMatchObject({ ok: true, sourceKey: "instagram", status: "queued", accepted: true, runId: 9003, read: 0 });
      expect(reprocessIngestionSource).toHaveBeenCalledWith("instagram");
      expect(runIngestionSourceChunk).not.toHaveBeenCalled();
    } finally {
      setSandboxMocksAllowed(true);
      if (originalToken === undefined) delete process.env.META_INSTAGRAM_TOKEN; else process.env.META_INSTAGRAM_TOKEN = originalToken;
      if (originalAccount === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID; else process.env.META_INSTAGRAM_ACCOUNT_ID = originalAccount;
    }
  });
  it("pagina e filtra Stories, preservando auditoria sanitizada", async () => {
    const fakeDb = { select: () => ({ from: () => ({ orderBy: () => ({ limit: async () => [{ id: 77, startedAt: new Date(), details: JSON.stringify({ instagram: { filteredStories: [{ id: "story-1", username: "meulugar.bar", mediaOrigin: "story", imageUrl: "https://example.com/story.png", sourceUrl: "https://instagram.com/meulugar.bar", postedAt: "2026-08-29T01:00:00.000Z", expiresAt: null, ocrText: "Rolê hoje", rawText: "Rolê hoje", reasons: ["sem data"], status: "approved", approvedBy: "admin-open-id", approvedAt: "2026-08-29T02:00:00.000Z" }] } }) }] }) }) }) };
    vi.mocked(getDb).mockResolvedValue(fakeDb as never);
    const result = await appRouter.createCaller(context("admin")).adminRoutine.filteredStories({ offset: 0, limit: 1, reason: "SEM DATA" });
    expect(result).toMatchObject({ total: 1, offset: 0, limit: 1, hasNextPage: false });
    expect(result.items[0]).toMatchObject({ id: "story-1", approvedBy: "admin-open-id", status: "approved" });
    expect(result.items[0]?.postedAt).toBe("2026-08-29T01:00:00.000Z");
    expect(result.items[0]?.approvedAt).toBe("2026-08-29T02:00:00.000Z");
    const csv = await appRouter.createCaller(context("admin")).adminRoutine.filteredStoriesCsv({ offset: 0, limit: 25, reason: "sem data", status: "approved", username: "meulugar", from: "2026-08-29", to: "2026-08-29" });
    expect(csv.contentType).toBe("text/csv;charset=utf-8");
    expect(csv.csv).toContain('"story-1"');
    expect(csv.csv).not.toContain('"story-2"');
  });
  it("retorna JSON filtrado e pagina o histórico de auditoria", async () => {
    let selectCount = 0;
    const query = (value: unknown) => ({ from() { return this; }, where() { return this; }, orderBy() { return this; }, limit() { return this; }, offset() { return Promise.resolve(value); }, then(resolve: (result: unknown) => unknown) { return Promise.resolve(value).then(resolve); } });
    vi.mocked(getDb).mockResolvedValue({ select: () => { selectCount += 1; return query(selectCount === 2 ? [{ action: "ocr_edit", previousText: "antes", nextText: "depois", status: null, actorOpenId: "admin-open-id", createdAt: new Date("2026-08-29T02:00:00.000Z") }] : selectCount === 3 ? [{ count: 1 }] : []); } } as never);
    const caller = appRouter.createCaller(context("admin")).adminRoutine;
    const json = await caller.filteredStoriesJson({ offset: 0, limit: 25, sort: [{ column: "source", direction: "asc" }] });
    expect(json.contentType).toBe("application/json");
    expect(JSON.parse(json.json)).toEqual([]);
    const page = await caller.filteredStoryAuditHistory({ storyId: "story-1", offset: 0, limit: 1 });
    expect(page).toMatchObject({ total: 1, offset: 0, limit: 1, hasNextPage: false });
    expect(page.items[0]).toMatchObject({ action: "ocr_edit", actorOpenId: "admin-open-id", createdAt: "2026-08-29T02:00:00.000Z" });
  });
  it("retorna acknowledgement JSON estrito ao sincronizar Stories", async () => {
    const result = await appRouter.createCaller(context("admin")).adminRoutine.syncStories({});
    expect(result).toEqual({ success: true });
    expect(runIngestionSourceChunk).toHaveBeenCalledWith({ sourceKey: "instagram", dryRun: false, storiesOnly: true });
  });
  it("retorna 422 sanitizado quando Stories não tem token Apify em modo real", async () => {
    const originalToken = process.env.APIFY_API_TOKEN;
    delete process.env.APIFY_API_TOKEN;
    setSandboxMocksAllowed(false);
    try {
      await expect(appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "instagram", dryRun: false, storiesOnly: true })).rejects.toThrow("Token da Apify não configurado para a rotina de Stories.");
      expect(runIngestionSourceChunk).not.toHaveBeenCalled();
    } finally {
      setSandboxMocksAllowed(true);
      if (originalToken === undefined) delete process.env.APIFY_API_TOKEN; else process.env.APIFY_API_TOKEN = originalToken;
    }
  });
  it("converte credencial rejeitada pelo provedor em erro 422 sanitizado", async () => {
    const originalToken = process.env.META_INSTAGRAM_TOKEN;
    const originalAccount = process.env.META_INSTAGRAM_ACCOUNT_ID;
    process.env.META_INSTAGRAM_TOKEN = "meta-token";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "account-id";
    setSandboxMocksAllowed(false);
    ingestionMocks.reprocessIngestionSource.mockResolvedValueOnce({ ok: false, sourceKey: "instagram", routine: "instagram-agenda", imported: 0, counts: { read: 0, filtered: 0, persisted: 0, duplicates: 0 }, degraded: false, error: "Falha na integração meta (HTTP 403)" });
    try {
      await expect(appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "instagram", dryRun: false })).rejects.toThrow("Configuração da integração Instagram/Apify ausente ou inválida.");
    } finally {
      setSandboxMocksAllowed(true);
      if (originalToken === undefined) delete process.env.META_INSTAGRAM_TOKEN; else process.env.META_INSTAGRAM_TOKEN = originalToken;
      if (originalAccount === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID; else process.env.META_INSTAGRAM_ACCOUNT_ID = originalAccount;
    }
  });
  it("converte ECONNREFUSED do Instagram em fallback sandbox serializável", async () => {
    vi.mocked(runIngestionSourceChunk).mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const result = await appRouter.createCaller(context("admin")).adminRoutine.runSource({ sourceKey: "instagram", dryRun: false });
    expect(result).toMatchObject({ ok: true, sourceKey: "instagram", status: "SANDBOX_RESTRICTED", sandboxRestricted: true, previewMock: true, errors: ["Fonte restrita no ambiente de preview; fallback sandbox aplicado."] });
  });
  it("converte falha de proxy em acknowledgement sandbox no syncStories", async () => {
    vi.mocked(runIngestionSourceChunk).mockRejectedValueOnce(new Error("Failed to fetch ECONNREFUSED"));
    const result = await appRouter.createCaller(context("admin")).adminRoutine.syncStories({});
    expect(result).toEqual({ success: true });
  });
  it("rejeita o disparo manual por usuário comum", async () => {
    await expect(appRouter.createCaller(context("user")).adminRoutine.runNow()).rejects.toThrow();
    expect(runWednesdayRoutineNow).not.toHaveBeenCalled();
    expect(queueWednesdayRoutineNow).not.toHaveBeenCalled();
    await expect(appRouter.createCaller(context("user")).adminRoutine.syncStories({})).rejects.toThrow();
  });
});
