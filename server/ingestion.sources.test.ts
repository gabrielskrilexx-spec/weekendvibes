import { describe, expect, it, vi } from "vitest";
import { discoverArticketEventLinks, filterDisabledPublicSourceUrls, getConfiguredSourceUrls, isIngresseCatalogRootUrl, isIngresseEventUrl, parseIngresseEventPayload, preFilterIngresseCandidate } from "./ingestion";

describe("ingestion source configuration", () => {
  it("excludes URLs whose persisted public source is disabled", () => {
    expect(filterDisabledPublicSourceUrls([
      "https://www.ingresse.com/",
      "https://articket.com.br/",
    ], new Set(["public:ingresse"]))).toEqual(["https://articket.com.br/"]);
  });

  it("reads the configured public source URLs", () => {
    const focused = process.env.INGESTION_FOCUS_URLS;
    delete process.env.INGESTION_FOCUS_URLS;
    try {
      vi.stubEnv("INGESTION_SOURCE_URLS", "https://articket.com.br/,https://blacktag.com.br/");
      expect(getConfiguredSourceUrls()).toEqual(expect.arrayContaining([
        "https://articket.com.br/",
        "https://blacktag.com.br/",
        "https://www.ingresse.com/reveillon-guaruja-2027/",
        "https://www.ingresse.com/laroc-guaruja-apresenta-meduza/",
      ]));
    } finally {
      vi.unstubAllEnvs();
      if (focused !== undefined) process.env.INGESTION_FOCUS_URLS = focused;
    }
  });

  it("mantém a página específica do APÊ 22 no catálogo WeTicket", () => {
    expect(getConfiguredSourceUrls()).toContain("https://weticket.com.br/ap-22-edio-helloween-pedro-qua");
  });
});


describe("JSON public source configuration", () => {
  it("does not leak brackets or quotes into configured URLs", () => {
    const focused = process.env.INGESTION_FOCUS_URLS;
    delete process.env.INGESTION_FOCUS_URLS;
    try {
      vi.stubEnv("INGESTION_SOURCE_URLS", JSON.stringify(["https://example.com/a", "https://example.com/b"]));
      const urls = getConfiguredSourceUrls();
      expect(urls).toContain("https://example.com/a");
      expect(urls).toContain("https://example.com/b");
      expect(urls.every(url => !/[\\[\\]\\\"']/.test(url))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      if (focused !== undefined) process.env.INGESTION_FOCUS_URLS = focused;
    }
  });
});

describe("public event discovery", () => {
  it("expõe o discoverer Articket para o Cron de agenda pública", () => {
    expect(discoverArticketEventLinks("<article><a href='/e/7358/sub-plants-halloween'>Verilonguinho Santos</a></article>", "https://articket.com.br/", ["verilonguinho"])).toEqual(["https://articket.com.br/e/7358/sub-plants-halloween"]);
  });

  it("identifica a raiz HTML da Ingresse para usar somente o adaptador JSON nos eventos", () => {
    expect(isIngresseCatalogRootUrl("https://www.ingresse.com/")).toBe(true);
    expect(isIngresseCatalogRootUrl("https://www.ingresse.com/laroc-guaruja-apresenta-meduza/")).toBe(false);
  });

  it("não trata checkout cart.ingresse.com como página de evento", () => {
    expect(isIngresseEventUrl("https://cart.ingresse.com/0d06f793-7eed-4f2e-973f-2e77a2e3e6dd/tickets?coupon=ISAVIEIRA")).toBe(false);
    expect(isIngresseEventUrl("https://www.ingresse.com/laroc-guaruja-apresenta-reveillon-2027-feat-mau-p/")).toBe(true);
  });

  it.each([
    ["amazonense", "blockedVenue"],
    ["klubinho", "blockedVenue"],
    ["unidos-do-morro", "blockedVenue"],
  ] as const)("bloqueia %s antes da consulta ao detalhe JSON", (slug, reason) => {
    expect(preFilterIngresseCandidate(`https://www.ingresse.com/${slug}-funk-santos/`)).toEqual({ accepted: false, reason });
  });

  it("rejeita evidência explícita de região ou gênero fora do escopo, mas mantém candidato desconhecido", () => {
    expect(preFilterIngresseCandidate("https://www.ingresse.com/show-sertanejo-campinas/").accepted).toBe(false);
    expect(preFilterIngresseCandidate("https://www.ingresse.com/evento-funk-em-local-novo/")).toEqual({ accepted: true });
  });

  it("usa dates, venue.address e banner quando sessions/place não estão no nível esperado", () => {
    const structured = parseIngresseEventPayload({
      name: "Réveillon no Laroc",
      dates: [{ startDate: "2026-12-31T23:00:00-03:00" }],
      venue: { name: "Laroc Club Guarujá", address: { streetAddress: "Rodovia Ariovaldo, s/n", addressLocality: "Guarujá", addressRegion: "SP" } },
      banner: { xLarge: "https://cdn.example/laroc-xl.jpg" },
    }, "https://www.ingresse.com/reveillon-no-laroc/");
    expect(structured).toMatchObject({ title: "Réveillon no Laroc", eventDate: "2026-12-31T23:00:00-03:00", locationName: "Laroc Club Guarujá", city: "Guarujá", imageUrl: "https://cdn.example/laroc-xl.jpg" });
  });

  it("aceita data por extenso e local/cidade em JSON-LD aninhado", () => {
    const structured = parseIngresseEventPayload({
      title: "Baile no Moby Dick",
      description: "Dia 21 de novembro de 2026 às 23:00. Santos.",
      jsonLd: { name: "Baile no Moby Dick", startDate: "2026-11-21T23:00:00-03:00", location: { name: "Moby Dick", address: { addressLocality: "Santos", streetAddress: "Av. Vicente de Carvalho, 30" } } },
      image: "https://cdn.example/moby.jpg",
    }, "https://www.ingresse.com/baile-no-moby-dick/");
    expect(structured).toMatchObject({ eventDate: "2026-11-21T23:00:00-03:00", locationName: "Moby Dick", city: "Santos", address: "Av. Vicente de Carvalho, 30, Santos", imageUrl: "https://cdn.example/moby.jpg" });
  });

  it("maps the public Ingresse API payload into a structured event page", async () => {
    const { fetchIngresseEventApi } = await import("./ingestion");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 104949,
      title: "Laroc Guarujá apresenta: Réveillon 2027 feat. Mau P",
      description: "<p>Open bar e música eletrônica.</p>",
      sessions: [{ dateTime: "2026-12-31T23:00:00+00:00", status: "available" }],
      place: { name: "Laroc Club Guarujá", city: "Guarujá", state: "SP", street: "Rodovia Ariovaldo de Almeida de Viana, S/n", location: { lat: -23.89409, lon: -46.18753 } },
      poster: { large: "https://kraken.ingresse.com/event/posters/104949/large.jpg" },
      externalLink: "https://cart.ingresse.com/event/104949/tickets",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const page = await fetchIngresseEventApi("https://www.ingresse.com/laroc-guaruja-apresenta-reveillon-2027-feat-mau-p/");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("api-site.ingresse.com/events/laroc-guaruja-apresenta-reveillon-2027-feat-mau-p"),
      expect.objectContaining({ headers: expect.any(Headers) }),
    );
    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const requestHeaders = new Headers(requestInit.headers);
    expect(requestHeaders.get("accept")).toBe("application/json");
    expect(requestHeaders.get("accept-language")).toBe("pt-BR,pt;q=0.9,en;q=0.8");
    expect(requestHeaders.get("cache-control")).toBe("no-cache");
    expect(requestHeaders.get("user-agent")).toContain("Mozilla/5.0");
    expect(page.structured).toMatchObject({
      title: "Laroc Guarujá apresenta: Réveillon 2027 feat. Mau P",
      eventDate: "2026-12-31T23:00:00+00:00",
      locationName: "Laroc Club Guarujá",
      city: "Guarujá",
      latitude: "-23.89409",
      longitude: "-46.18753",
      sourceUrl: "https://cart.ingresse.com/event/104949/tickets",
    });
    expect(page.text).toContain("música eletrônica");
    vi.unstubAllGlobals();
  });

  it("uses the last-known-good payload when the Ingresse API later fails", async () => {
    const { fetchIngresseEventApi } = await import("./ingestion");
    const url = "https://www.ingresse.com/laroc-guaruja-apresenta-reveillon-2027-feat-mau-p/";
    const payload = { title: "Réveillon 2027", summary: "Música eletrônica", eventDate: "2026-12-31T23:00:00+00:00", locationName: "Laroc Club Guarujá", address: "Guarujá", city: "Guarujá", category: "balada", genre: "house_eletronica", priceCents: 0, sourceUrl: url, imageUrl: "https://example.com/poster.jpg", latitude: "-23.89409", longitude: "-46.18753" };
    const cache = { cacheKey: "ingresse:laroc-guaruja-apresenta-reveillon-2027-feat-mau-p", sourceKey: "public:ingresse", sourceUrl: url, payload: JSON.stringify(payload), latitude: payload.latitude, longitude: payload.longitude };
    const cacheStore = { read: vi.fn().mockResolvedValue(cache), write: vi.fn().mockResolvedValue(undefined) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("indisponível", { status: 503 })));
    const page = await fetchIngresseEventApi(url, cacheStore);
    expect(page.cacheFallback).toMatchObject({ used: true, status: 503 });
    expect(page.fetchFailure).toMatchObject({ status: 503 });
    expect(page.structured).toMatchObject({ title: "Réveillon 2027", locationName: "Laroc Club Guarujá", latitude: "-23.89409", longitude: "-46.18753" });
    expect(cacheStore.read).toHaveBeenCalledWith(cache.cacheKey);
    vi.unstubAllGlobals();
  });

  it.each([403, 404, 429])("não faz retry nem usa cache para HTTP %s do detalhe Ingresse", async status => {
    const { fetchIngresseEventApi } = await import("./ingestion");
    const url = "https://www.ingresse.com/evento-funk-santos/";
    const cacheStore = { read: vi.fn().mockResolvedValue({ payload: JSON.stringify({ title: "obsoleto" }) }), write: vi.fn() };
    const fetchMock = vi.fn().mockResolvedValue(new Response("bloqueado", { status }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchIngresseEventApi(url, cacheStore)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(cacheStore.read).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("extracts Articket and Blacktag event links from source HTML", async () => {
    const { extractPublicEventLinks, containsTargetVenue } = await import("./ingestion");
    const html = '<a href="/e/123/show-verilonguinho">Show</a><a href="/eventos/456/moby-house">Moby</a><a href="https://example.com/outro">Outro</a>';
    expect(extractPublicEventLinks(html, "https://articket.com.br/")).toEqual(["https://articket.com.br/e/123/show-verilonguinho"]);
    expect(containsTargetVenue("Moby Dick, Santos - SP", ["moby dick"])).toBe(true);
    expect(containsTargetVenue("Laroc Club Guarujá", ["laroc club guaruja"])).toBe(true);
    expect(containsTargetVenue("Guarujá Golf Club", ["guaruja golf club"])).toBe(true);
    expect(containsTargetVenue("Arena desconhecida, Santos - SP", ["moby dick", "laroc club guaruja", "guaruja golf club"])).toBe(false);
    expect(containsTargetVenue("Flamingo Music Bar, Santos - SP", ["flamingo music bar"])).toBe(true);
    expect(containsTargetVenue("Arena desconhecida, Santos - SP", ["Outro local"])).toBe(false);
  });
});
