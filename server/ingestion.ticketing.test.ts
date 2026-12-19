import { describe, expect, it, vi } from "vitest";
import { formatArticketSourceName } from "./db";
import { ARTICKET_FETCH_MAX_ATTEMPTS, ARTICKET_FETCH_TIMEOUT_MS, BLACKPASS_FETCH_TIMEOUT_MS, BLUE_MED_FETCH_TIMEOUT_MS, buildPublicEventIdentity, classifyPublicDiscoveryAccess, containsTargetVenue, discoverArticketEventLinks, EVENTOS_LITORAL_FETCH_TIMEOUT_MS, extractMrIngressosListingEvents, extractPublicEventLinks, fetchBlackPassEventPage, filterArticketRegionalCandidates, getIngresseFetchTimeoutMs, getMonitoredPublicBrand, getPublicCatalogFallbackUrls, getTrackedPublicBrand, isArticketRegionalCandidate, matchesPublicTarget, matchesTrackedPublicBrand, PARQUE_VALONGO_FETCH_TIMEOUT_MS, parseArticketEventMetadata, parseBlackPassCatalogEvent, parseBlackPassEventMetadata, parseBlueMedAgendaEvents, parseEventosLitoralOrganizerMetadata, parseMrIngressosEventMetadata, parseRaArenaVeranoEvents, parseParqueValongoEventMetadata, parseSymplaEventMetadata, parseTicket360EventMetadata, PUBLIC_TICKETING_FETCH_TIMEOUT_MS, preFilterTicket360Candidate, filterTicket360CandidateUrls, TICKET360_PUBLIC_CATALOG_URL, isPublicCatalogUrl, parseTicketingEventMetadata, parseWeTicketEventMetadata, publicSourceKey, selectCanonicalAggregatorUrl, SYMPLA_FETCH_TIMEOUT_MS, WETICKET_FETCH_TIMEOUT_MS } from "./ingestion";

describe("adapters de ticketeiras oficiais", () => {
  it("reconhece marcas monitoradas dinamicamente só nas plataformas configuradas", () => {
    const brands = [{
      name: "Plants Santos",
      cities: ["Santos"],
      platforms: ["Sympla", "Ingresse"],
      matchTerms: ["Plants Santos", "PlantsSantos"],
    }];

    expect(getMonitoredPublicBrand("Festival PlantsSantos edição verão", "public:sympla", brands)?.name).toBe("Plants Santos");
    expect(getTrackedPublicBrand("Festival PlantsSantos edição verão", "public:ingresse", brands)).toBe("Plants Santos");
    expect(matchesTrackedPublicBrand("Plants Santos", "public:zig", brands)).toBe(false);
    const nossoAfter = [{ name: "Nosso After", cities: ["Guarujá", "Santos"], platforms: ["Bilheterias itinerantes"], matchTerms: ["Nosso After", "NossoAfter"] }];
    expect(matchesPublicTarget("Nosso After GTA VI Edition — Praça Dr. Walter Belian, Guarujá", "public:ingresse", [], nossoAfter)).toBe(true);
    const instagramBrand = [{ name: "Nosso After", cities: ["Guarujá", "Santos"], platforms: ["Instagram"], matchTerms: ["nossoafterguaruja"] }];
    expect(getMonitoredPublicBrand("nossoafterguaruja agenda", "instagram:nossoafterguaruja", instagramBrand)?.name).toBe("Nosso After");
    const plants = [{ slug: "plants-santos", name: "Plants", cities: ["Santos", "Guarujá"], platforms: ["Instagram", "Gandaya"], matchTerms: ["Plants", "plantssantos", "@plantssantos"] }];
    expect(getMonitoredPublicBrand("Plants — evento em Santos", "public:gandaya", plants)?.name).toBe("Plants");
    expect(getMonitoredPublicBrand("Plants — evento em Santos", "public:zig", plants)).toBeUndefined();
  });

  it("gera identidade consistente para edições da mesma marca monitorada", () => {
    const brands = [{
      name: "The Crew",
      cities: ["Santos"],
      platforms: ["ArTicket"],
      matchTerms: ["The Crew"],
    }];

    const first = buildPublicEventIdentity("public:articket", "The Crew apresenta DJ A", "2030-11-20T23:00:00-03:00", "https://articket.com.br/e/9001/the-crew-dj-a", brands);
    const second = buildPublicEventIdentity("public:articket", "The Crew apresenta DJ B", "2030-11-20T23:00:00-03:00", "https://articket.com.br/e/9002/the-crew-dj-b", brands);
    expect(first).toBe(second);
  });

  it("normaliza o payload embutido do Ticket360 e classifica Casa Grande", () => {
    const html = String.raw`<script>self.__next_f.push([1,"...\\"ev\\":{\\"id\\":\\"34199\\",\\"title\\":\\"Festa do Hawaii\\",\\"venue\\":\\"Casa Grande Hotel Resort \\u0026 Spa\\",\\"city\\":\\"Guarujá\\",\\"date\\":\\"2026-11-21\\",\\"doorsTime\\":\\"19h30\\",\\"image\\":\\"https://images.ticket360.com.br/hawaii.webp\\"}"])</script><h1>Festa do Hawaii</h1>`;
    expect(parseTicket360EventMetadata(html, "https://www.ticket360.com.br/evento/34199/ingressos-para-festa-do-hawaii/ingressos")).toMatchObject({
      title: "Festa do Hawaii",
      eventDate: "2026-11-21T19:30:00-03:00",
      locationName: "Casa Grande Hotel Resort & Spa",
      city: "Guarujá",
      category: "balada",
      genre: "",
    });
    expect(publicSourceKey("https://www.ticket360.com.br/evento/34199/ingressos-para-festa-do-hawaii/ingressos")).toBe("public:ticket360");
    expect(containsTargetVenue("Casa Grande Hotel Resort & Spa, Guarujá", ["casa grande hotel resort"])).toBe(true);
  });

  it("normaliza metadados públicos do Black Pass", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Jungle Room • Pink Edition",
      startDate: "2026-09-04T23:00:00-03:00",
      location: { name: "GOAT CLUB", address: { addressLocality: "Santos", streetAddress: "Rua Example, 100" } },
      offers: { price: 80 },
    })}</script><meta property="og:image" content="https://api.blackpass.com.br/web/events/goat.jpg">`;
    const parsed = parseBlackPassEventMetadata(html, "https://blackpass.com.br/event/700");
    expect(parsed).toMatchObject({ title: "Jungle Room • Pink Edition", eventDate: "2026-09-04T23:00:00-03:00", locationName: "GOAT CLUB", city: "Santos", priceCents: 8000, sourceUrl: "https://blackpass.com.br/event/700" });
  });

  it("busca o HTML da página do evento Black Pass sem consultar a API JSON obsoleta", async () => {
    const url = "https://blackpass.com.br/event/700";
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Jungle Room", startDate: "2030-09-04T23:00:00-03:00", location: { name: "GOAT CLUB", address: { addressLocality: "Santos" } } })}</script>`;
    const fetchMock = vi.fn().mockResolvedValue(new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    const page = await fetchBlackPassEventPage(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(page).toMatchObject({ adapter: "blackpass", structured: { title: "Jungle Room", city: "Santos" } });
    vi.unstubAllGlobals();
  });

  it("preserva horário explícito em data numérica completa", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ name: "Show no GOAT", startDate: "2030-11-28T23:30:00-03:00", location: { name: "GOAT CLUB", address: { addressLocality: "Santos" } } })}</script>`;
    expect(parseTicketingEventMetadata(html, "https://tickets.example/show")).toMatchObject({ eventDate: "2030-11-28T23:30:00-03:00", eventDateEstimated: false, sourceUrl: "https://tickets.example/show" });
  });

  it("marca data completa sem horário como provisória às 20h BRT", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ name: "Festival no GOAT", startDate: "2030-11-28", location: { name: "GOAT CLUB", address: { addressLocality: "Santos" } } })}</script>`;
    expect(parseTicketingEventMetadata(html, "https://tickets.example/festival")).toMatchObject({ eventDate: "2030-11-28T20:00:00-03:00", eventDateEstimated: true, sourceUrl: "https://tickets.example/festival" });
  });

  it("rejeita data sem ano em vez de inferir o ano", () => {
    const html = `<title>Festa no GOAT</title><main>GOAT CLUB, Santos — 20.MAR</main>`;
    expect(parseTicketingEventMetadata(html, "https://tickets.example/sem-ano")).toBeUndefined();
  });

  it("normaliza item do catálogo JSON público do Black Pass", () => {
    const parsed = parseBlackPassCatalogEvent({
      id: 700,
      title: "Jungle Room - Pink Edition",
      address: "Rua do Comércio, 63",
      address_comp: "GOAT CLUB",
      latlng: "-23.9325438,-46.3318910",
      dates: [{ dstart: "2026-09-05T02:00:00.000Z", dstop: "2026-09-05T02:00:00.000Z", status: 1 }],
      poster: { poster_vertical: "/web/events/jungle.jpg" },
    });
    expect(parsed).toMatchObject({ title: "Jungle Room - Pink Edition", locationName: "GOAT CLUB", city: "Santos", latitude: "-23.9325438", longitude: "-46.3318910", sourceUrl: "https://blackpass.com.br/event/700" });
  });

  it("preserva preço explícito do catálogo e ignora datas inativas", () => {
    const parsed = parseBlackPassCatalogEvent({ id: 701, name: "Pagode no GOAT CLUB", address_comp: "GOAT CLUB", city: "Santos", price: "75,50", dates: [{ dstart: "2030-09-20T22:00:00.000Z", status: "0" }, { dstart: "2030-09-21T22:00:00.000Z", status: "1" }] });
    expect(parsed).toMatchObject({ eventDate: "2030-09-21T22:00:00.000Z", priceCents: 7550 });
    expect(BLACKPASS_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("normaliza metadados públicos do Mr Ingressos", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Isso é Boteco",
      startDate: "2026-08-29T22:00:00-03:00",
      location: { name: "Boteco Almare", address: { addressLocality: "Guarujá", streetAddress: "Av. Atlântica, 200" } },
      offers: { price: "45.50" },
    })}</script>`;
    const parsed = parseMrIngressosEventMetadata(html, "https://mringressos.com.br/comprar/439/isso-e-boteco");
    expect(parsed).toMatchObject({ title: "Isso é Boteco", city: "Guarujá", priceCents: 4550 });
  });

  it("separa preço base, taxa e promoção do MR Ingressos", () => {
    const html = `<title>Baile do Invictus</title><main>Baile do Invictus Mix, Funk 11 de dezembro de 2026 Abertura das Portas: 22h00 Rua Francisco Alves, 72, Pae Cara - Guarujá/SP Amazonense 1º lote - Compre 1 Ganhe 2 R$ 50,00 (+ 5,00 Taxa) 1º lote - Unissex R$ 30,00 (+ 3,00 Taxa)</main>`;
    expect(parseMrIngressosEventMetadata(html, "https://mringressos.com.br/comprar/493/baile-do-invictus")).toMatchObject({
      priceCents: 3000,
      priceBaseCents: 3000,
      feeCents: 300,
      promotionRule: "Compre 1 Ganhe 2",
    });
  });

  it("separa as quatro datas da página editorial da RA e normaliza Guarujá", () => {
    const html = `<main>Arena Verão Guarujá 2027 Arena Jequitimar Natanzinho Lima 03/01/2027 Jorge &amp; Mateus 10/01/2027 Menos é Mais 17/01/2027 Pablo 22/01/2027 <a href="https://www.quero2ingressos.com.br/arena-verao">Comprar</a></main>`;
    const parsed = parseRaArenaVeranoEvents(html, "https://raentretenimento.com/eventos/ingressos-desconto-arena-verao-guaruja/");
    expect(parsed).toHaveLength(4);
    expect(parsed[2]).toMatchObject({ city: "Guarujá", locationName: "Arena Jequitimar", rejectionReason: "genre", officialTicketUrl: "https://www.quero2ingressos.com.br/arena-verao" });
  });

  it("reconhece RA e iHoje como fontes públicas sem relaxar o filtro editorial", () => {
    expect(publicSourceKey("https://raentretenimento.com/eventos/ingressos-desconto-arena-verao-guaruja/")).toBe("public:raentretenimento");
    expect(publicSourceKey("https://ihoje.com/santos/eventos")).toBe("public:ihoje");
  });

  it("distingue bloqueio Cloudflare de rota n4u inexistente", () => {
    expect(classifyPublicDiscoveryAccess("public:ihoje", 403)).toBe("blocked_cloudflare");
    expect(classifyPublicDiscoveryAccess("public:n4u", 404)).toBe("route_unavailable");
    expect(classifyPublicDiscoveryAccess("public:n4u", 200)).toBe("healthy");
  });

  it("prioriza a bilheteria oficial sobre o link do agregador", () => {
    expect(selectCanonicalAggregatorUrl([
      "https://ihoje.com/events/pandance-Bmn7flVCKCJF",
      "https://articket.com.br/e/7424/pandance?utm_source=ihoje",
    ], "https://ihoje.com/events/pandance-Bmn7flVCKCJF")).toBe("https://articket.com.br/e/7424/pandance?utm_source=ihoje");
  });

  it("descobre cards reais do catálogo Mr Ingressos e deduplica destaque/agenda", () => {
    const html = `<a href="/comprar/442/se-beber-nao-case">SEX, 28 AGO · 19h00 Se beber Não Case Dolores Bar e Restaurante - Guarujá, SP</a><a href="https://mringressos.com.br/comprar/442/se-beber-nao-case">duplicado</a><a href="/comprar/439/isso-e-boteco">SAB, 29 AGO · 22h00 Isso é Boteco Boteco Almare - Guarujá, SP</a>`;
    expect(extractMrIngressosListingEvents(html)).toHaveLength(2);
    expect(extractMrIngressosListingEvents(html)[0]).toMatchObject({ url: "https://mringressos.com.br/comprar/442/se-beber-nao-case", title: "Se beber Não Case" });
  });

  it("descobre rotas Black Pass no HTML e em atributos incorporados", () => {
    const html = `<a href="/event/700">Jungle Room</a><div data-url="/event/692"></div>`;
    expect(extractPublicEventLinks(html, "https://blackpass.com.br/events")).toEqual(["https://blackpass.com.br/event/700", "https://blackpass.com.br/event/692"]);
  });

  it("usa apenas rotas alternativas comprovadas para catálogos que responderem 404", () => {
    expect(getPublicCatalogFallbackUrls("https://blacktag.com.br/")).toEqual(["https://blacktag.com.br/eventos"]);
    expect(getPublicCatalogFallbackUrls("https://blackpass.com.br/")).toEqual(["https://blackpass.com.br/events"]);
    expect(getPublicCatalogFallbackUrls("https://www.sympla.com.br/eventos?city=santos-sp")).toEqual([]);
  });

  it("normaliza variações de rotas Blacktag e slugs personalizados do Ingresse", () => {
    const blacktag = `<a href="/evento/halloween-curvao?utm_source=feed#ingressos">Halloween</a><a href="/eventos/house-night?fbclid=abc">House Night</a><div data-url="/events/sunset-session?gclid=track"></div>`;
    expect(extractPublicEventLinks(blacktag, "https://blacktag.com.br/")).toEqual([
      "https://blacktag.com.br/evento/halloween-curvao",
      "https://blacktag.com.br/eventos/house-night",
      "https://blacktag.com.br/events/sunset-session",
    ]);
    const ingresse = `<a href="/laroc-guaruja-apresenta-dubdogz-nostalgia/?utm_campaign=agenda">Dubdogz</a>`;
    expect(extractPublicEventLinks(ingresse, "https://www.ingresse.com/")).toEqual([
      "https://www.ingresse.com/laroc-guaruja-apresenta-dubdogz-nostalgia/",
    ]);
    expect(extractPublicEventLinks('<script>"/eventos/santos-sp"</script>', "https://www.sympla.com.br/eventos?city=santos-sp")).toEqual([]);
  });

  it("normaliza o estado JSON público de um evento Sympla", () => {
    const state = { props: { pageProps: { hydrationData: { eventHydration: { event: {
      name: "Festa House no GOAT CLUB", logoUrl: "https://images.sympla.com.br/event.jpg",
      startDateMultiFormat: { ISO8601: "2030-09-22T22:00:00-03:00" },
      eventsAddress: { name: "GOAT CLUB", address: "Rua Example", addressNum: "100", city: "Santos", state: "SP", geolocation: { latitude: -23.93, longitude: -46.33 } },
      strippedDetail: "DJ set de tech house e música eletrônica. Ingressos a partir de R$ 80,00",
    } } } } } };
    const html = `<meta property="og:title" content="Festa House no GOAT CLUB"><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(state)}</script>`;
    expect(parseSymplaEventMetadata(html, "https://www.sympla.com.br/evento/festa-house/123")).toMatchObject({ title: "Festa House no GOAT CLUB", eventDate: "2030-09-22T22:00:00-03:00", locationName: "GOAT CLUB", city: "Santos", genre: "house_eletronica", priceCents: 8000, sourceUrl: "https://www.sympla.com.br/evento/festa-house/123" });
  });

  it("descobre links de eventos Sympla em páginas de busca", () => {
    expect(extractPublicEventLinks('<a href="/evento/festa-house/123">Festa</a>', "https://www.sympla.com.br/eventos?city=santos-sp")).toEqual(["https://www.sympla.com.br/evento/festa-house/123"]);
    expect(SYMPLA_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("normaliza evento WeTicket do O Beco com data em português e lote", () => {
    const html = `<title>APÊ 22 — Especial Halloween</title><meta property="og:image" content="https://cdn.weticket.com.br/ape22.jpg"><main>APÊ 22 — Especial Halloween O BECO, SANTOS, SP Sexta-feira, 30 de outubro de 2026, às 22:00 horas. Ingressos 1º lote R$ 45,00</main>`;
    expect(parseWeTicketEventMetadata(html, "https://www.weticket.com.br/ape-22-especial-halloween")).toMatchObject({ title: "APÊ 22 — Especial Halloween", eventDate: "2026-10-30T22:00:00-03:00", locationName: "O BECO", city: "Santos", priceCents: 4500, sourceUrl: "https://www.weticket.com.br/ape-22-especial-halloween" });
    expect(containsTargetVenue("O BECO, Santos", ["o beco"])).toBe(true);
    expect(WETICKET_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("mantém o timeout do Ingresse limitado para tolerar respostas lentas", () => {
    const previous = process.env.INGRESSE_FETCH_TIMEOUT_MS;
    try {
      delete process.env.INGRESSE_FETCH_TIMEOUT_MS;
      expect(getIngresseFetchTimeoutMs()).toBe(15_000);
      process.env.INGRESSE_FETCH_TIMEOUT_MS = "25000";
      expect(getIngresseFetchTimeoutMs()).toBe(20_000);
      process.env.INGRESSE_FETCH_TIMEOUT_MS = "1000";
      expect(getIngresseFetchTimeoutMs()).toBe(3_000);
    } finally {
      if (previous === undefined) delete process.env.INGRESSE_FETCH_TIMEOUT_MS;
      else process.env.INGRESSE_FETCH_TIMEOUT_MS = previous;
    }
  });

  it("aceita apenas venues da allowlist oficial", () => {
    expect(containsTargetVenue("GOAT CLUB, Santos", ["goat club"])).toBe(true);
    expect(containsTargetVenue("Dolores Bar e Restaurante - Guarujá", ["dolores bar e restaurante"])).toBe(true);
    expect(containsTargetVenue("Sede Vicente - Guarujá", ["goat club", "dolores bar e restaurante"])).toBe(false);
  });

  it("normaliza evento musical estruturado do Parque Valongo", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Festival de Música no Parque Valongo", description: "Festival de música eletrônica com DJ set", startDate: "2030-10-12T18:00:00-03:00", location: { name: "Parque Valongo", address: { addressLocality: "Santos", streetAddress: "Rua Antônio Prado, s/nº" } } })}</script><p>Festival de música eletrônica com DJ set</p>`;
    expect(parseParqueValongoEventMetadata(html, "https://www.turismosantos.com.br/pt-br/eventos/parque-valongo-musica")).toMatchObject({ title: "Festival de Música no Parque Valongo", city: "Santos", locationName: "Parque Valongo", genre: "house_eletronica" });
    expect(PARQUE_VALONGO_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("usa fallback HTML do Parque Valongo quando o JSON-LD está ausente", () => {
    const html = `<article class="evento"><h2>Festival de Música no Parque Valongo</h2><time datetime="2030-10-12T18:00:00-03:00"></time><p>Parque Valongo, Santos — festival com DJ e música eletrônica</p></article>`;
    expect(parseParqueValongoEventMetadata(html, "https://www.turismosantos.com.br/pt-br/eventos/parque-valongo-musica")).toMatchObject({
      title: "Festival de Música no Parque Valongo",
      eventDate: "2030-10-12T18:00:00-03:00",
      city: "Santos",
      locationName: "Parque Valongo",
      genre: "house_eletronica",
    });
  });

  it("reconhece a página pública do produtor Eventos Litoral sem fabricar evento", () => {
    const parsed = parseEventosLitoralOrganizerMetadata("<title>Eventos Litoral</title><main>Eventos Litoral próximos eventos Articket Santos</main>", "https://articket.com.br/o/58/eventos-litoral");
    expect(parsed?.text).toContain("Eventos Litoral");
    expect(parsed?.sourceUrl).toBe("https://articket.com.br/o/58/eventos-litoral");
    expect(publicSourceKey("https://www.turismosantos.com.br/pt-br/tags/parque-valongo")).toBe("public:parque-valongo");
    expect(publicSourceKey("https://articket.com.br/o/58/eventos-litoral")).toBe("public:eventos-litoral");
    expect(EVENTOS_LITORAL_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("normaliza evento Articket associado ao produtor Eventos Litoral", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Feijuca no Arcos", startDate: "2030-11-28T20:00:00-03:00", location: { name: "Arcos do Valongo", address: { addressLocality: "Santos", streetAddress: "Rua Antônio Prado, s/nº" } }, offers: { price: "50.00" } })}</script><meta property="og:image" content="https://cdn.example/feijuca.jpg"><main>Feijuca no Arcos Santos samba pagode</main>`;
    expect(containsTargetVenue("Arcos do Valongo, Santos", ["arcos do valongo"])).toBe(true);
    expect(parseArticketEventMetadata(html, "https://articket.com.br/e/7163/feijuca-no-arcos-tiee")).toMatchObject({ title: "Feijuca no Arcos", eventDate: "2030-11-28T20:00:00-03:00", locationName: "Arcos do Valongo", city: "Santos", priceCents: 5000, category: "evento_musical", genre: "" });
    expect(publicSourceKey("https://articket.com.br/e/7163/feijuca-no-arcos-tiee")).toBe("public:articket");
  });
  it("captura dinamicamente a virada de lote da página Articket", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "O Encontro — Edição Sunset", startDate: "2030-12-12T18:00:00-03:00", location: { name: "Parque Valongo", address: { addressLocality: "Santos", streetAddress: "Rua Antônio Prado" } }, offers: { name: "2º Lote", price: "75.00", description: "Ingresso inteiro" } })}</script><main>O Encontro — Edição Sunset 2º Lote R$ 75,00 Parque Valongo Santos</main>`;
    expect(parseArticketEventMetadata(html, "https://articket.com.br/e/7160/o-encontro")).toMatchObject({ title: "O Encontro — Edição Sunset", priceCents: 7500, priceNote: "2º Lote — Ingresso inteiro", locationName: "Parque Valongo", city: "Santos" });
  });
  it("classifica Sub - Plants e corrige Verilonguinho para Santos", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Sub - Plants | Halloween", startDate: "2026-10-23T23:00:00-03:00", location: { name: "Verilonguinho", address: { addressLocality: "São Paulo", streetAddress: "Rua do Comércio, 72" } }, offers: { price: "70.00" } })}</script><main>Sub - Plants Halloween Plants Santos Verilonguinho Santos open bar Halloween, DJ set de música eletrônica</main>`;
    expect(parseArticketEventMetadata(html, "https://articket.com.br/e/7358/sub-plants-halloween")).toMatchObject({ locationName: "Verilonguinho", city: "Santos", category: "balada", genre: "house_eletronica", priceCents: 7000 });
  });
  it("formata o slug Articket como nome provisório legível", () => {
    expect(formatArticketSourceName("https://articket.com.br/e/7128/mix-santos-welcome")).toBe("Mix Santos Welcome");
    expect(formatArticketSourceName("https://articket.com.br/e/7160/o-encontro?utm_source=agenda")).toBe("O Encontro");
  });
  it("descobre apenas cards Articket de Santos ou Guarujá com venue permitido", () => {
    const html = `<article><a href="/e/7358/sub-plants-halloween">Sub Plants Verilonguinho Santos</a></article><article><a href="/e/9000/evento-fora">Evento em São Paulo</a></article>`;
    expect(discoverArticketEventLinks(html, "https://articket.com.br/", ["verilonguinho"])).toEqual(["https://articket.com.br/e/7358/sub-plants-halloween"]);
  });

  it("filtra candidatos ArTicket fora da Baixada antes do enriquecimento", () => {
    const candidates = [
      { url: "https://articket.com.br/e/1/festa-santos", name: "Festa de verão" },
      { url: "https://articket.com.br/e/2/noite-em-sao-paulo", name: "Noite em São Paulo" },
      { url: "https://articket.com.br/e/3/show-laroc", name: "Laroc Club" },
    ];
    expect(isArticketRegionalCandidate(candidates[0], [])).toBe(true);
    expect(isArticketRegionalCandidate(candidates[2], ["Laroc Club"])).toBe(true);
    expect(filterArticketRegionalCandidates(candidates, ["Laroc Club"])).toMatchObject({
      regional: [candidates[0], candidates[2]],
      filtered: [candidates[1]],
    });
    expect(ARTICKET_FETCH_TIMEOUT_MS).toBe(15_000);
    expect(ARTICKET_FETCH_MAX_ATTEMPTS).toBe(1);
  });

  it("extrai somente eventos musicais futuros elegíveis da agenda Blue Med", () => {
    const html = `<div class="card-evento"><img src="https://cdn.example/roberto.png"><p class="titulo-evento">SHOW ROBERTO CARLOS</p><p class="data-evento">31/10/2026</p><p class="botao-evento"><a href="https://eventim.com.br/roberto">saiba</a></p></div><div class="card-evento"><p class="titulo-evento">EVENTO FECHADO</p><p class="data-evento">01/11/2026</p></div><div class="card-evento"><p class="titulo-evento">SHOW PAGODIN COM BELO</p><p class="data-evento">23/11/2026</p></div>`;
    const parsed = parseBlueMedAgendaEvents(html, "https://santosconventioncenter.com.br/agenda-2026/");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ title: "SHOW PAGODIN COM BELO", city: "Santos", locationName: "Santos Convention Center", genre: "samba_pagode", sourceUrl: "https://santosconventioncenter.com.br/agenda-2026/" });
    expect(containsTargetVenue("Blue Med Convention Center, Santos", ["blue med convention center"])).toBe(true);
    expect(containsTargetVenue("Mendes Convention Center, Santos", ["mendes convention center"])).toBe(true);
    expect(publicSourceKey("https://santosconventioncenter.com.br/agenda-2026/")).toBe("public:blue-med");
    expect(BLUE_MED_FETCH_TIMEOUT_MS).toBe(20_000);
  });
});
