import { afterEach, describe, expect, it, vi } from "vitest";
import { containsTargetVenue, extractPublicEventLinks, fetchZigRegionalEventLinks, filterExplicitPublicSourceUrls, filterZigRegionalApiEvents, getConfiguredSourceUrls, parseZigEventMetadata, sanitizePublicSourceUrl, ZIG_DRY_RUN_DISCOVERY_LIMIT, ZIG_FETCH_TIMEOUT_MS } from "./ingestion";

describe("Zig Tickets adapter", () => {
  it("extrai Curvão e Praia Verde a partir do Markdown entregue sob CAPTCHA", () => {
    const curvao = `# RÉVEILLON CURVÃO 2027 - OPEN BAR\n- **Quando:** quinta-feira, 31 de dezembro de 2026 às 20:00\n- **Onde:** Curvão Surf House, Guarujá, SP\n- **Endereço:** Avenida Miguel Estefno, 2435 - Enseada, Guarujá, SP\nDJ set de música eletrônica`;
    expect(parseZigEventMetadata(curvao, "https://zig.tickets/eventos/reveillon-curvao-2027")).toMatchObject({ title: "RÉVEILLON CURVÃO 2027 - OPEN BAR", eventDate: "2026-12-31T20:00:00-03:00", locationName: "Curvão Surf House", city: "Guarujá", category: "balada", genre: "house_eletronica" });
    const praia = `# PRAIA VERDE SUMMER - INIMIGOS DA HP\n- **Quando:** sexta-feira, 20 de novembro de 2026 às 17:00\n- **Onde:** Guarujá, SP\n- **Endereço:** Avenida Marechal Deodoro da Fonseca, 773 - Pitangueiras, Guarujá, SP\nPRAIA VERDE BEACH CLUB Música eletrônica e experiências`;
    expect(parseZigEventMetadata(praia, "https://zig.tickets/eventos/praia-verde-summer-inimigos-da-hp")).toMatchObject({ title: "PRAIA VERDE SUMMER - INIMIGOS DA HP", eventDate: "2026-11-20T17:00:00-03:00", locationName: "Praia Verde Beach Club", city: "Guarujá", category: "evento_musical", genre: "house_eletronica" });
  });

  it("discovers internal event routes from the catalog HTML", () => {
    const html = `
      <a href="/eventos/froid-santos"><span>Froid em Santos</span><small>Santos</small></a>
      <a href="https://zig.tickets/eventos/laroc-guaruja"><span>Laroc Guarujá</span><small>Guarujá</small></a>
      <a href="/evento/halloween-na-curvao"><span>Halloween na Curvão</span><small>Curvão Surf House, Guarujá</small></a>
      <a href="/eventos/japa-faz-a-festa-cabelinho">Japa Vila Velha</a>
      <a href="/categorias/funk">Funk</a>
      <a href="https://example.com/eventos/fora-da-fonte">External</a>
    `;

    expect(extractPublicEventLinks(html, "https://zig.tickets/pt-BR")).toEqual([
      "https://zig.tickets/eventos/froid-santos",
      "https://zig.tickets/eventos/laroc-guaruja",
      "https://zig.tickets/evento/halloween-na-curvao",
    ]);
  });

  it("limits public ingestion to the explicitly selected source URLs", () => {
    const configured = [
      "https://zig.tickets/evento/halloween-na-curvao",
      "https://zig.tickets/eventos/reveillon-curvao-2027",
      "https://zig.tickets/pt-BR",
    ];
    expect(filterExplicitPublicSourceUrls(configured, ["https://zig.tickets/evento/halloween-na-curvao?utm_source=admin"])).toEqual([configured[0]]);
    expect(filterExplicitPublicSourceUrls(configured)).toEqual(configured);
  });

  it("parses Zig JSON-LD metadata with precise schedule and price", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Froid em Santos",
      startDate: "2026-10-10T22:00:00-03:00",
      location: { name: "Arena Club", address: { streetAddress: "Av. Ana Costa, 100", addressLocality: "Santos" } },
      offers: { price: "89.90" },
    })}</script><meta property="og:image" content="https://cdn.example/froid.jpg">`;
    expect(parseZigEventMetadata(html, "https://zig.tickets/eventos/froid-santos")).toMatchObject({
      title: "Froid em Santos",
      eventDate: "2026-10-10T22:00:00-03:00",
      locationName: "Arena Club",
      city: "Santos",
      category: "",
      genre: "",
      priceCents: 8990,
    });
  });

  it("classifica o INSIDE 001 do Curvão como balada eletrônica", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Inside 001",
      startDate: "2026-10-23T20:00:00-03:00",
      location: { name: "Curvão Surf House", address: { streetAddress: "Avenida Miguel Estefno", addressLocality: "Guarujá" } },
      description: "O verão começa mais cedo. DJ set de techno e música eletrônica.",
      offers: { price: 15 },
    })}</script><p>DJ set de techno e música eletrônica</p>`;
    expect(parseZigEventMetadata(html, "https://zig.tickets/eventos/inside-001")).toMatchObject({
      title: "Inside 001",
      locationName: "Curvão Surf House",
      city: "Guarujá",
      category: "balada",
      genre: "house_eletronica",
    });
    expect(containsTargetVenue("Curvão Surf House, Guarujá", ["curvao surf house"])).toBe(true);
  });

  it("normaliza Osuco Black And White com data, Santos e menor preço público", () => {
    const html = `<meta property="og:image" content="https://cdn.zig.tickets/osuco.jpg"><script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Osuco Black And White",
      startDate: "2026-10-16T22:00:00-03:00",
      location: { name: "Osuco", address: { streetAddress: "Santos, SP", addressLocality: "Santos" } },
      offers: [{ price: "80.00" }],
    })}</script>`;
    expect(parseZigEventMetadata(html, "https://zig.tickets/eventos/osuco-black-and-white")).toMatchObject({
      title: "Osuco Black And White",
      eventDate: "2026-10-16T22:00:00-03:00",
      locationName: "Osuco",
      city: "Santos",
      priceCents: 8000,
      imageUrl: "https://cdn.zig.tickets/osuco.jpg",
      sourceUrl: "https://zig.tickets/eventos/osuco-black-and-white",
    });
  });

  it("mantém a Zig no catálogo padrão e usa timeout de 20 segundos", () => {
    expect(getConfiguredSourceUrls()).toContain("https://zig.tickets/pt-BR");
    expect(ZIG_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("usa uma consulta regional curta no Dry-run, sem reduzir a descoberta real", async () => {
    const requestedUrls: string[] = [];
    const payload = { data: Array.from({ length: 30 }, (_, index) => ({ slug: `evento-${index}`, url: `https://zig.tickets/eventos/evento-${index}` })) };
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      requestedUrls.push(String(input));
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(payload) };
    }));

    const dryRun = await fetchZigRegionalEventLinks("Santos", { dryRun: true });
    const realRun = await fetchZigRegionalEventLinks("Guarujá");

    expect(new URL(requestedUrls[0]).searchParams.get("per_page")).toBe(String(ZIG_DRY_RUN_DISCOVERY_LIMIT));
    expect(dryRun.urls).toHaveLength(ZIG_DRY_RUN_DISCOVERY_LIMIT);
    expect(dryRun.dryRunSampling).toEqual({ limit: ZIG_DRY_RUN_DISCOVERY_LIMIT, discovered: 30, inspected: ZIG_DRY_RUN_DISCOVERY_LIMIT });
    expect(new URL(requestedUrls[1]).searchParams.get("per_page")).toBe("50");
    expect(realRun.urls).toHaveLength(30);
    expect(realRun.dryRunSampling).toBeUndefined();
  });

  it("filtra antes do detalhe apenas cidade fora do escopo, data passada e gênero inelegível explícito", () => {
    const result = filterZigRegionalApiEvents({ data: [
      { slug: "funk-santos", url: "https://zig.tickets/eventos/funk-santos", title: "Baile Funk", city: "Santos", starts_at: "2030-12-01T22:00:00-03:00" },
      { slug: "sp", url: "https://zig.tickets/eventos/sp", title: "Baile Funk", city: "São Paulo", starts_at: "2030-12-01T22:00:00-03:00" },
      { slug: "past", url: "https://zig.tickets/eventos/past", title: "Rap no Guarujá", city: "Guarujá", starts_at: "2020-12-01T22:00:00-03:00" },
      { slug: "pagode", url: "https://zig.tickets/eventos/pagode", title: "Pagode", city: "Santos", starts_at: "2030-12-01T22:00:00-03:00" },
      { slug: "unknown", url: "https://zig.tickets/eventos/unknown", title: "Agenda especial", starts_at: "2030-12-01T22:00:00-03:00" },
    ] }, new Date("2026-11-30T00:00:00Z"));

    expect(result.urls).toEqual([
      "https://zig.tickets/eventos/funk-santos",
      "https://zig.tickets/eventos/unknown",
    ]);
    expect(result.filtered).toBe(3);
  });

  it("filtra venue bloqueada e venue não autorizada quando a listagem já informa o local", () => {
    const result = filterZigRegionalApiEvents({ data: [
      { slug: "curvao", url: "https://zig.tickets/eventos/curvao", title: "Baile eletrônico", city: "Guarujá", starts_at: "2030-12-01T22:00:00-03:00", location: { name: "Curvão Surf House", city: "Guarujá" } },
      { slug: "amazonense", url: "https://zig.tickets/eventos/amazonense", title: "Baile funk", city: "Guarujá", starts_at: "2030-12-01T22:00:00-03:00", location: { name: "Amazonense", city: "Guarujá" } },
      { slug: "fora", url: "https://zig.tickets/eventos/fora", title: "Baile funk", city: "Santos", starts_at: "2030-12-01T22:00:00-03:00", location: { name: "Casa não cadastrada", city: "Santos" } },
    ] }, new Date("2026-11-30T00:00:00Z"), ["Curvão Surf House"]);

    expect(result.urls).toEqual(["https://zig.tickets/eventos/curvao"]);
    expect(result.filtered).toBe(2);
  });

  it("infere Osuco pelo conteúdo quando o JSON-LD não informa venue", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ name: "Osuco Gold Edition", startDate: "2030-10-16T22:00:00-03:00", location: { address: { addressLocality: "Santos" } }, offers: { price: "80.00" } })}</script>`;
    expect(parseZigEventMetadata(html, "https://zig.tickets/eventos/osuco-gold-edition")).toMatchObject({ locationName: "Osuco", city: "Santos" });
  });

  it("remove rastreadores e aceita aliases oficiais da allowlist", () => {
    expect(sanitizePublicSourceUrl("https://zig.tickets/eventos/osuco-black-and-white?utm_source=x&fbclid=y#section")).toBe("https://zig.tickets/eventos/osuco-black-and-white");
    expect(containsTargetVenue("O Beco Bar, Santos", ["o beco bar"])).toBe(true);
    expect(containsTargetVenue("O Beco Santos", ["o beco santos"])).toBe(true);
    expect(containsTargetVenue("Praia Verde Beach Club, Guarujá", ["praia verde beach club"])).toBe(true);
    expect(containsTargetVenue("Praia Verde, Guarujá", ["praia verde"])).toBe(true);
    expect(containsTargetVenue("Casa Grande Hotel Resort, Guarujá", ["casa grande hotel resort"])).toBe(true);
    expect(containsTargetVenue("Casa Grande Hotel, Guarujá", ["casa grande hotel"])).toBe(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
});
