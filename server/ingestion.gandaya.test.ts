import { describe, expect, it, vi } from "vitest";
import { extractGandayaEventLinks, fetchGandayaRegionalEventLinks, filterGandayaRegionalCandidates, isAllowedManualImportVenue, parseGandayaEventMetadata, publicPageToOneOffEvent, publicSourceKey } from "./ingestion";
import { DEFAULT_INGESTION_SOURCES, listIndexableVenueCatalogForTest } from "./db";

describe("Gandaya public adapter", () => {
  it("parses a structured event with clean description, São Paulo date and durable S3 image", () => {
    const parsed = parseGandayaEventMetadata({
      alias: "plants-no-espaco-14",
      title: "Plants — Santos",
      description: "**Uma noite especial de música eletrônica**\n\nIngressos e line-up no local.",
      date: "2026-12-12T02:00:00.000Z",
      lowestTicketPrice: 45,
      imageKey: "flyer-123.png",
      location: { name: "Espaço 14", address: "Rua do Comércio, 14 - Centro, Santos - SP", latitude: -23.93, longitude: -46.33 },
    });
    expect(parsed).toMatchObject({ title: "Plants — Santos", city: "Santos", locationName: "Espaço 14", priceCents: 4500, sourceUrl: "https://gandaya.dance/events/plants-no-espaco-14", imageUrl: "https://gandaya-prod.s3.us-east-2.amazonaws.com/flyer-123.png" });
    expect(parsed?.summary).not.toContain("**");
  });

  it("parses the real Gandaya detail contract with nested date and location address", () => {
    const parsed = parseGandayaEventMetadata({
      id: 2088,
      alias: "sorry-project-46c6",
      title: "Sorry Project",
      description: "Uma noite de funk e rap em Santos.",
      tags: ["funk"],
      date: { startDate: "2026-12-05T01:00:00.000Z", endDate: "2026-12-05T08:00:00.000Z" },
      imageKey: "b8fce99f-ba71-475e-875a-9eeb977755f3",
      location: { name: "Centro Histórico de Santos", address: "Centro, Santos - SP, 11010-000, Brasil" },
    });
    expect(parsed).toMatchObject({
      title: "Sorry Project",
      eventDate: "2026-12-05T01:00:00.000Z",
      city: "Santos",
      locationName: "Centro Histórico de Santos",
      genre: "funk",
      imageUrl: "https://gandaya-prod.s3.us-east-2.amazonaws.com/b8fce99f-ba71-475e-875a-9eeb977755f3",
    });
  });

  it("keeps only Santos and Guarujá before detail fetches", () => {
    const result = filterGandayaRegionalCandidates([
      { alias: "santos", location: "Espaço 14", text: "Santos - SP" },
      { alias: "guaruja", location: "Praiô", text: "Guarujá - SP" },
      { alias: "rio", location: "Centro", text: "Rio de Janeiro" },
      { alias: "praia-grande", location: "Clube", text: "Praia Grande" },
      { alias: "santos-dumont", location: "Bosque Esperia", address: "Av. Santos Dumont, 1313 - Santana, São Paulo - SP" },
      { alias: "artist-santos", location: "Hotel Prince Tower", address: "R. Mamoré, 305 - Bom Retiro, São Paulo - SP", text: "Line-up: Bolinha Santos" },
    ]);
    expect(result.regional).toHaveLength(2);
    expect(result.filtered).toHaveLength(4);
  });

  it("does not infer city from Santos Dumont or an artist name", () => {
    expect(parseGandayaEventMetadata({
      alias: "santos-dumont",
      title: "Samba do Mel",
      description: "Funk ao som dos DJs.",
      date: { startDate: "2026-12-05T20:00:00.000Z" },
      location: { name: "Bosque Esperia", address: "Av. Santos Dumont, 1313 - Santana, São Paulo - SP" },
    }, undefined, { allowMissingClassification: true })?.city).toBe("");
    expect(parseGandayaEventMetadata({
      alias: "artist-santos",
      title: "Som D' Preto",
      description: "Samba e pagode.",
      lineup: [{ name: "Bolinha Santos" }],
      date: { startDate: "2026-12-05T20:00:00.000Z" },
      location: { name: "Hotel Prince Tower", address: "R. Mamoré, 305 - Bom Retiro, São Paulo - SP" },
    }, undefined, { allowMissingClassification: true })?.city).toBe("");
  });

  it("discovers aliases from the public front-page payload", () => {
    expect(extractGandayaEventLinks({ main: { alias: "main-event" }, sections: [{ events: [{ alias: "santos-event" }] }], otherEvents: [{ alias: "other-event" }] })).toEqual([
      "https://gandaya.dance/events/main-event",
      "https://gandaya.dance/events/santos-event",
      "https://gandaya.dance/events/other-event",
    ]);
    expect(publicSourceKey("https://gandaya.dance/")).toBe("public:gandaya");
  });

  it("discovers aliases from the real POST /events/list array payload", () => {
    expect(extractGandayaEventLinks([
      { id: 2088, alias: "sorry-project-46c6", title: "Sorry Project" },
      { id: 2089, alias: "outro-evento", title: "Outro evento" },
    ])).toEqual([
      "https://gandaya.dance/events/sorry-project-46c6",
      "https://gandaya.dance/events/outro-evento",
    ]);
  });

  it("consulta POST /events/list, mantém apenas Santos/Guarujá e retorna diagnóstico", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/events/list")) {
        expect(url).toContain("take=100");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({});
        return new Response(JSON.stringify([
          { alias: "sorry-project-46c6", title: "Sorry Project" },
          { alias: "baile-guaruja", title: "Baile Guarujá" },
          { alias: "evento-rio", title: "Evento Rio" },
        ]), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/search?")) {
        return new Response(JSON.stringify({ events: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const alias = url.split("/").at(-1);
      const detail = alias === "sorry-project-46c6"
          ? { alias, title: "Sorry Project", description: "Uma noite de funk", date: { startDate: "2099-12-06T01:00:00.000Z" }, location: { name: "Centro Histórico de Santos", address: "Centro, Santos - SP" } }
        : alias === "baile-guaruja"
          ? { alias, title: "Baile Guarujá", description: "Festa de funk e música eletrônica", date: { startDate: "2099-12-06T01:00:00.000Z" }, location: { name: "Praiô", address: "Guarujá - SP" } }
          : { alias, title: "Evento Rio", description: "Funk", date: { startDate: "2099-12-07T01:00:00.000Z" }, location: { name: "Casa Rio", address: "Rio de Janeiro - RJ" } };
      return new Response(JSON.stringify(detail), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(fetchGandayaRegionalEventLinks()).resolves.toMatchObject({
        urls: ["https://gandaya.dance/events/sorry-project-46c6", "https://gandaya.dance/events/baile-guaruja"],
        listingCount: 3,
        regionalFiltered: 1,
        truncated: false,
        status: "succeeded",
      });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("não consulta shell SPA e mantém busca complementar vazia sem candidatos", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).not.toContain("gandaya.dance/?city=");
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(fetchGandayaRegionalEventLinks()).resolves.toMatchObject({ listingCount: 0, status: "empty", urls: [], searchTermsAttempted: 1 });
    } finally { vi.stubGlobal("fetch", originalFetch); }
  });

  it("consulta /search para Mimada, deduplica o slug e descarta evento privado com motivo explícito", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events/list")) return new Response(JSON.stringify([{ alias: "mimada-casa-412-b028", title: "Mimada Casa 412" }]), { status: 200 });
      if (url.includes("/search?")) {
        expect(url).toContain("term=mimada");
        return new Response(JSON.stringify({ events: [{ alias: "mimada-casa-412-b028", title: "Mimada Casa 412" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ alias: "mimada-casa-412-b028", title: "Mimada Casa 412", marketplaceStatus: "PRIVATE", organization: { approved: false }, date: { startDate: "2026-12-26T01:00:00.000Z" } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(fetchGandayaRegionalEventLinks()).resolves.toMatchObject({ listingCount: 1, detailsAttempted: 1, privateOrUnapprovedOrMissingClassification: 1, searchTermsAttempted: 1, status: "empty", urls: [] });
      expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/events/mimada-casa-412-b028"))).toHaveLength(1);
    } finally { vi.stubGlobal("fetch", originalFetch); }
  });

  it("limita o enriquecimento da listagem a três requisições simultâneas", async () => {
    const originalFetch = globalThis.fetch;
    let active = 0; let maximum = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events/list")) return new Response(JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ alias: `event-${i}`, title: `Evento ${i}` }))), { status: 200, headers: { "content-type": "application/json" } });
      if (url.includes("/search?")) return new Response(JSON.stringify({ events: [] }), { status: 200, headers: { "content-type": "application/json" } });
      active += 1; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 5)); active -= 1;
      return new Response(JSON.stringify({ alias: url.split("/").at(-1), title: "Festa Santos", date: { startDate: "2099-12-05T01:00:00.000Z" }, location: { name: "GOAT CLUB", address: "Santos - SP" }, description: "Funk" }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    try { await fetchGandayaRegionalEventLinks(); expect(maximum).toBeLessThanOrEqual(3); } finally { vi.stubGlobal("fetch", originalFetch); }
  });

  it.each([403, 404, 429])("não repete listagem em HTTP %s", async (status) => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response("upstream blocked", { status }));
    vi.stubGlobal("fetch", fetchMock);
    try { await expect(fetchGandayaRegionalEventLinks()).resolves.toMatchObject({ status: "failed" }); expect(fetchMock).toHaveBeenCalledTimes(1); } finally { vi.stubGlobal("fetch", originalFetch); }
  });

  it("marca truncamento quando a quinta página ainda informa cursor seguinte", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/events/list")) {
        return new Response(JSON.stringify(Array.from({ length: 100 }, () => ({ alias: "evento-santos", title: "Evento Santos" }))), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/search?")) return new Response(JSON.stringify({ events: [] }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({
        alias: "evento-santos",
        title: "Evento Santos",
        date: { startDate: "2099-12-05T01:00:00.000Z" },
        location: { name: "Arena Club", address: "Santos - SP", city: "Santos" },
        description: "Funk",
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(fetchGandayaRegionalEventLinks()).resolves.toMatchObject({
        listingCount: 1,
        detailsAttempted: 1,
        truncated: true,
      });
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/events/list"))).toHaveLength(7);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("normalizes a Gandaya page for one-off import using explicit overrides", () => {
    const page = { url: "https://gandaya.dance/events/sorry-project-46c6", html: "", text: "Sorry Project", imageUrl: "https://gandaya-prod.s3.us-east-2.amazonaws.com/flyer", structured: { title: "Sorry Project", eventDate: "2026-12-05T01:00:00.000Z", locationName: "Centro Histórico de Santos", address: "Centro, Santos - SP", description: "", category: "balada" } };
    expect(publicPageToOneOffEvent(page, { cityOverride: "Santos", genreOverride: "funk" })).toMatchObject({ title: "Sorry Project", city: "Santos", genre: "funk", sourceUrl: page.url, imageUrl: page.imageUrl });
  });

  it("accepts the Gandaya API event without description/tags when overrides supply city and genre", () => {
    const parsed = parseGandayaEventMetadata({
      alias: "sorry-project-46c6",
      title: "Sorry Project",
      date: { startDate: "2026-12-05T01:00:00.000Z", endDate: "2026-12-05T08:00:00.000Z" },
      description: "",
      tags: [],
      lineup: [],
      location: { name: "Centro Histórico de Santos", address: "Santos - SP" },
      imageKey: "flyers/sorry-project.jpg",
    }, "https://gandaya.dance/events/sorry-project-46c6", { allowMissingClassification: true });
    expect(parsed).toMatchObject({ title: "Sorry Project", eventDate: "2026-12-05T01:00:00.000Z", imageUrl: "https://gandaya-prod.s3.us-east-2.amazonaws.com/flyers/sorry-project.jpg" });
    expect(publicPageToOneOffEvent({ url: "https://www.gandaya.dance/events/sorry-project-46c6", html: "", text: "", imageUrl: parsed?.imageUrl ?? "", structured: parsed }, { cityOverride: "Santos", genreOverride: "funk" })).toMatchObject({ city: "Santos", genre: "funk", sourceUrl: "https://www.gandaya.dance/events/sorry-project-46c6" });
  });

  it("resolve Mimada Casa 412 from the title when Gandaya returns a generic venue", () => {
    expect(parseGandayaEventMetadata({
      alias: "mimada-casa-412-b028",
      title: "Mimada Casa 412",
      description: "",
      date: { startDate: "2099-12-05T01:00:00.000Z" },
      location: { name: "Local a definir", address: "" },
    }, undefined, { allowMissingClassification: true })).toMatchObject({ title: "Mimada Casa 412", locationName: "Casa 412", city: "Santos", genre: "funk" });
  });

  it("blocks prohibited venues even when their text resembles a local", () => {
    expect(isAllowedManualImportVenue("Amazonense Santos", ["Amazonense", "Casa 412"])).toBe(false);
    expect(isAllowedManualImportVenue("Klubinho Guarujá", ["Klubinho", "Casa 412"])).toBe(false);
    expect(isAllowedManualImportVenue("Unidos do Morro", ["Unidos do Morro", "Casa 412"])).toBe(false);
    expect(isAllowedManualImportVenue("Casa 412", ["Casa 412"])).toBe(true);
  });
});

describe("Plants monitored brand", () => {
  it("is an Instagram source and is not exposed as a venue route", () => {
    expect(DEFAULT_INGESTION_SOURCES).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "instagram:plantssantos", name: "Plants", handle: "plantssantos", url: "https://www.instagram.com/plantssantos/" }),
    ]));
    expect(listIndexableVenueCatalogForTest().some(venue => /plants/i.test(`${venue.slug} ${venue.canonicalName}`))).toBe(false);
  });
});
