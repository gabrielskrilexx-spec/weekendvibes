import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverCandidatePages, getPublicEnrichmentConcurrency, limitDryRunCandidateUrls, runIngestionPipeline } from "./ingestion";
import { allowSourceAttempt } from "./circuit-breaker";

const mocks = vi.hoisted(() => ({
  saveEvent: vi.fn(),
  listActiveMonitoredBrands: vi.fn().mockResolvedValue([]),
  invokeLLM: vi.fn().mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ events: [{ title: "Show Dry-run", summary: "Evento musical", eventDate: "2030-08-14T20:00:00Z", locationName: "Vallum Garden", address: "Rua A, Santos", city: "Santos", category: "show", genre: "funk", priceCents: 1000, sourceUrl: "https://source.example/events", imageUrl: "", latitude: "", longitude: "" }] }) } }] }),
}));

vi.mock("./db", () => ({
  saveEvent: mocks.saveEvent,
  listActiveMonitoredBrands: mocks.listActiveMonitoredBrands,
  listActiveLocationAliasValues: vi.fn().mockResolvedValue(["vallum garden"]),
  listIngestionSources: vi.fn().mockResolvedValue([]),
  assertEventDateIsCurrentOrFuture: vi.fn(),
  getIngestionPayloadCache: vi.fn().mockResolvedValue(null),
  saveIngestionPayloadCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./circuit-breaker", () => ({
  allowSourceAttempt: vi.fn().mockResolvedValue({ allowed: true, state: "closed", nextAttemptAt: null }),
  registerSourceSuccess: vi.fn().mockResolvedValue(undefined),
  registerSourceFailure: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./_core/llm", () => ({ invokeLLM: mocks.invokeLLM }));

describe("public ingestion dry-run", () => {
  const originalFocus = process.env.INGESTION_FOCUS_URLS;

  it("limita o enriquecimento do Zig no Dry-run e informa a amostra", () => {
    const result = limitDryRunCandidateUrls("public:zig", Array.from({ length: 87 }, (_, index) => `https://zig.tickets/event/${index}`));
    expect(result.urls).toHaveLength(12);
    expect(result.sampling).toEqual({ sourceKey: "public:zig", limit: 12, discovered: 87, inspected: 12 });
  });

  it("mantém no máximo três requisições simultâneas no enriquecimento da Zig", () => {
    expect(getPublicEnrichmentConcurrency(["https://zig.tickets/eventos/funk-santos"])).toBe(3);
    expect(getPublicEnrichmentConcurrency(["https://www.ingresse.com/funk-santos/"])).toBe(3);
    expect(getPublicEnrichmentConcurrency(["https://source.example/events"])).toBe(3);
  });

  it("não busca o HTML completo do catálogo Zig durante a descoberta do Dry-run", async () => {
    process.env.INGESTION_FOCUS_URLS = "https://zig.tickets/pt-BR";
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      requestedUrls.push(String(input));
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ data: [{ slug: "funk-santos", url: "https://zig.tickets/eventos/funk-santos", city: "Santos", starts_at: "2030-12-01T22:00:00-03:00" }] }) };
    }));

    const result = await discoverCandidatePages({ dryRun: true, sourceKey: "public:zig" });

    expect(result.urls).toContain("https://zig.tickets/eventos/funk-santos");
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("m.zig.tickets/api/public/v1/events?");
    expect(requestedUrls[0]).not.toContain("zig.tickets/pt-BR");
  });

  it("não busca o HTML do catálogo Zig também na descoberta real", async () => {
    process.env.INGESTION_FOCUS_URLS = "https://zig.tickets/pt-BR";
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      requestedUrls.push(String(input));
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ data: [{ slug: "funk-santos", url: "https://zig.tickets/eventos/funk-santos", city: "Santos", starts_at: "2030-12-01T22:00:00-03:00" }] }) };
    }));

    const result = await discoverCandidatePages({ sourceKey: "public:zig" });

    expect(result.urls).toContain("https://zig.tickets/eventos/funk-santos");
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("m.zig.tickets/api/public/v1/events?");
    expect(requestedUrls[0]).not.toContain("zig.tickets/pt-BR");
  });

  afterEach(() => {
    if (originalFocus === undefined) delete process.env.INGESTION_FOCUS_URLS;
    else process.env.INGESTION_FOCUS_URLS = originalFocus;
    vi.unstubAllGlobals();
    mocks.saveEvent.mockClear();
    mocks.invokeLLM.mockClear();
    mocks.listActiveMonitoredBrands.mockResolvedValue([]);
    vi.mocked(allowSourceAttempt).mockResolvedValue({ sourceKey: "public:unknown", state: "closed", failureCount: 0, allowed: true, nextAttemptAt: null });
  });

  it("applies parsing and validation while never calling saveEvent", async () => {
    process.env.INGESTION_FOCUS_URLS = "https://source.example/events";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => "text/html" },
      text: async () => "Vallum Garden Santos",
      json: async () => ({}),
    }));

    const result = await runIngestionPipeline({ dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.dryRunAcceptedEvents).toBe(1);
    expect(result.persisted).toBe(0);
    expect(result.sourceReports).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "public:unknown", read: 1, persistable: 1 }),
      expect.objectContaining({ sourceKey: "public:ticket360", read: 0, discovery: expect.objectContaining({ discovered: 0, preFiltered: 0, enriched: 0 }) }),
      expect.objectContaining({ sourceKey: "public:gandaya", read: 0, discovery: expect.objectContaining({ discovered: 0, preFiltered: 0, enriched: 0 }) }),
    ]));
    expect(mocks.saveEvent).not.toHaveBeenCalled();
  });

  it("pula fonte pública em cooldown sem realizar uma requisição HTTP", async () => {
    process.env.INGESTION_FOCUS_URLS = "https://www.sympla.com.br/eventos?city=santos-sp";
    vi.mocked(allowSourceAttempt).mockResolvedValue({ sourceKey: "public:sympla", state: "open", failureCount: 1, allowed: false, nextAttemptAt: new Date("2026-11-10T00:00:00.000Z") });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await runIngestionPipeline();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.mocked(allowSourceAttempt)).toHaveBeenCalledWith("public:sympla");
    expect(result).toMatchObject({ skipped: true, reason: "Nenhuma fonte de ingestão configurada" });
  });

  it("carrega marcas ativas do Neon e aceita uma edição da cidade configurada", async () => {
    process.env.INGESTION_FOCUS_URLS = "https://source.example/events";
    mocks.listActiveMonitoredBrands.mockClear();
    mocks.listActiveMonitoredBrands.mockResolvedValue([{
      id: 1,
      slug: "plants-santos",
      name: "Plants Santos",
      cities: ["Santos"],
      platforms: ["Bilheterias itinerantes"],
      matchTerms: ["Plants Santos"],
      isActive: 1,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    }]);
    mocks.invokeLLM.mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ events: [{ title: "Plants Santos — edição de verão", summary: "Festa da produtora Plants Santos", eventDate: "2030-08-14T20:00:00Z", locationName: "Espaço sem alias", address: "Rua A, Santos", city: "Santos", category: "show", genre: "funk", priceCents: 1000, sourceUrl: "https://source.example/events", imageUrl: "", latitude: "", longitude: "" }] }) } }] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => "text/html" },
      text: async () => "Plants Santos — próxima edição em Santos",
      json: async () => ({}),
    }));

    const result = await runIngestionPipeline({ dryRun: true });

    expect(mocks.listActiveMonitoredBrands).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ dryRun: true, dryRunAcceptedEvents: 1, matchedSources: 1 });
    expect(mocks.saveEvent).not.toHaveBeenCalled();
  });

  it("salva data sem horário como revisão manual, preservando origem", async () => {
    process.env.INGESTION_FOCUS_URLS = "https://source.example/events";
    mocks.invokeLLM.mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ events: [{ title: "Show sem hora", summary: "Evento musical", eventDate: "2030-08-14T20:00:00-03:00", eventDateEstimated: true, locationName: "Vallum Garden", address: "Rua A, Santos", city: "Santos", category: "show", genre: "funk", priceCents: 1000, sourceUrl: "https://source.example/events", imageUrl: "", latitude: "", longitude: "" }] }) } }] });
    mocks.saveEvent.mockResolvedValue({ created: true, id: 42, updated: false });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, headers: { get: () => "text/html" }, text: async () => "Vallum Garden Santos", json: async () => ({}) }));

    await runIngestionPipeline();

    expect(mocks.saveEvent).toHaveBeenCalledWith(expect.objectContaining({ eventDate: new Date("2030-08-14T20:00:00-03:00"), sourceUrl: "https://source.example/events", isPublished: 0, isArchived: 0 }));
  });
});
