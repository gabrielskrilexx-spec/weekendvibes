import { beforeEach, describe, expect, it, vi } from "vitest";

const discoveryMocks = vi.hoisted(() => ({
  runGenreDiscoveryScan: vi.fn(),
}));

vi.mock("./genre-discovery", async importOriginal => ({
  ...(await importOriginal<typeof import("./genre-discovery")>()),
  runGenreDiscoveryScan: discoveryMocks.runGenreDiscoveryScan,
}));

import { appRouter } from "./routers";

const adminContext = () => ({
  user: { id: 1, openId: "discovery-contract-test", name: "Discovery Test", email: null, loginMethod: null, role: "admin", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
  req: { protocol: "https", headers: {} } as any,
  res: {} as any,
});

const scanPayload = {
  scannedPages: 2,
  eligible: 1,
  inserted: 1,
  duplicates: 0,
  filtered: 1,
  errors: 0,
  funnel: { fetched: 2, parsed: 2, rejectedByCity: 0, rejectedByGenre: 1, rejectedByDate: 0, duplicate: 0, eligible: 1, persisted: 1, blocked: 0, empty: 0 },
  platformStats: [{
    platform: "public:gandaya",
    state: "ok" as const,
    funnel: { fetched: 1, parsed: 1, rejectedByCity: 0, rejectedByGenre: 0, rejectedByDate: 0, duplicate: 0, eligible: 1, persisted: 1, blocked: 0, empty: 0 },
    apiDiagnostics: {
      listingCount: 4,
      regionalFiltered: 1,
      regionalAliases: 3,
      detailsAttempted: 3,
      detailsFailed: 0,
      privateOrUnapprovedOrMissingClassification: 1,
      searchTermsAttempted: 2,
      searchFailed: 0,
      outsideRegion: 1,
      missingGenre: 1,
      futureEligible: 1,
      truncated: false,
    },
    totalUrls: 1,
    totalEvents: 1,
    discardedByCity: 0,
    discardedByGenre: 0,
    duplicates: 0,
    duplicateItems: [],
    failures: 0,
    emptyPages: 0,
    apiStatus: "succeeded" as const,
    apiMessage: "Consulta concluída.",
  }],
};

describe("discovery.scanNow tRPC contract", () => {
  beforeEach(() => vi.clearAllMocks());

  it("aceita o payload real de telemetria Gandaya via createCaller", async () => {
    discoveryMocks.runGenreDiscoveryScan.mockResolvedValueOnce(scanPayload);

    const result = await appRouter.createCaller(adminContext()).discovery.scanNow({});

    expect(result).toMatchObject({ ...scanPayload, status: "succeeded", timedOut: false, errorCode: null, sourceKey: null, runId: null, requests: 2, candidatesFound: 1 });
    expect(discoveryMocks.runGenreDiscoveryScan).toHaveBeenCalledWith(expect.objectContaining({ sourceKey: undefined, sourceUrls: undefined, signal: expect.any(AbortSignal) }));
  });

  it("aceita execução individual por sourceKey e serializa falha sem Output validation failed", async () => {
    const error = Object.assign(new Error("deadline"), { code: "DISCOVERY_DEADLINE" });
    discoveryMocks.runGenreDiscoveryScan.mockRejectedValueOnce(error);

    const result = await appRouter.createCaller(adminContext()).discovery.scanNow({ sourceKey: "public:gandaya" });

    expect(result).toMatchObject({ status: "partial", timedOut: true, errorCode: "DISCOVERY_DEADLINE", sourceKey: "public:gandaya", scannedPages: 0, candidatesFound: 0 });
  });

  it("mantém o contrato estrito e rejeita uma métrica de diagnóstico desconhecida", async () => {
    discoveryMocks.runGenreDiscoveryScan.mockResolvedValueOnce({
      ...scanPayload,
      platformStats: [{
        ...scanPayload.platformStats[0],
        apiDiagnostics: { ...scanPayload.platformStats[0].apiDiagnostics, segredoInterno: "não deve passar" },
      }],
    });

    await expect(appRouter.createCaller(adminContext()).discovery.scanNow({})).rejects.toThrow("Output validation failed");
  });
});
