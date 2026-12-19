import { describe, expect, it, beforeEach, vi } from "vitest";
import { eq, or } from "drizzle-orm";
import { ingestionSources } from "../drizzle/schema";
import * as dbModule from "./db";
import { getDb, DEFAULT_INGESTION_SOURCES, DEFAULT_MONITORED_BRANDS } from "./db";
import { extractDiscoverableInstagramLinks, discoverMonitoredBrandEventLinks } from "./instagram-pipeline";
import { selectInstagramApifyTargets } from "./instagram-pipeline";
import { DRY_RUN_INSTAGRAM_PROFILE_LIMIT, selectDryRunInstagramTargets } from "./instagram-pipeline";
import { isMetaInvalidUserError, createStructuredEventRejection, fetchInstagramPosts, fetchInstagramPostsDetailed, fetchMetaBusinessDiscoveryPostsDetailed, getInstagramSessionGeneration, isInstagramTransportFailure, isMetaCredentialFailure, isMetaPermissionFailure, extractMetaGraphErrorMessage, normalizeStructuredEventDate, fetchInstagramStories, fetchApifyStoriesAndHighlights, getApifySyncTimeoutMs, getApifyActorMaxRuntimeSecs, hasApprovedAgendaText, hasRecentApifySignal, hasRegionalHashtag, INSTAGRAM_TARGETS, getInstagramTargetCity, resolveInstagramEventCity, isWithinInstagramLookback, summarizeStructuredRejections, validateStructuredInstagramEvent, buildInstagramScraperPayload, buildInstagramStoriesScraperPayload, isAgendaHighlightTitle, normalizeInstagramMediaItem, normalizeInstagramMediaPayload, createMeuLugarSandboxStoryMock, extractOcrText, buildOcrAuditEntries, shouldExtractInstagramMediaOcr, resolveInstagramVisualUrl, extractStructuredEventsForTest, limitInstagramStoriesForCost, INSTAGRAM_OCR_CONCURRENCY, validateMetaBusinessDiscoveryProfile, decodeInstagramRedirectUrl, extractInstagramRedirectedLinks, extractInstagramEventLink, persistInstagramCoverImage } from "./instagram-pipeline";

it("reconhece o erro Meta code 110 sem tratá-lo como credencial expirada", () => {
  expect(isMetaInvalidUserError(400, '{"error":{"message":"Invalid user id","code":110}}')).toBe(true);
  expect(isMetaInvalidUserError(400, '{"error":{"message":"Invalid OAuth access token","code":190}}')).toBe(false);
});

it("distingue rejeição de requisição, permissão e credencial na resposta HTTP 400", () => {
  const unsupportedRequest = JSON.stringify({ error: { message: "Unsupported get request for this profile", type: "OAuthException", code: 100 } });
  const expiredToken = JSON.stringify({ error: { message: "OAuth token rejected", type: "OAuthException", code: 190 } });
  const missingPermission = JSON.stringify({ error: { message: "Permission denied", type: "OAuthException", code: 10 } });
  expect(isMetaCredentialFailure(400, unsupportedRequest)).toBe(false);
  expect(isMetaPermissionFailure(400, unsupportedRequest)).toBe(false);
  expect(isMetaCredentialFailure(400, expiredToken)).toBe(true);
  expect(isMetaPermissionFailure(400, missingPermission)).toBe(true);
  expect(isMetaCredentialFailure(400, missingPermission)).toBe(false);
});

it("redige tokens e query strings em respostas JSON ou não JSON da Meta", () => {
  const unsafeBody = 'upstream error at https://graph.facebook.com/v26.0/me?access_token=meta-secret Bearer apify-secret';
  const message = extractMetaGraphErrorMessage(unsafeBody, 400);
  expect(message).toContain("[redacted]");
  expect(message).not.toContain("meta-secret");
  expect(message).not.toContain("apify-secret");
});

describe("validação prévia de perfis Meta", () => {
  it("só aprova um Business Discovery oficial com HTTP 200", async () => {
    vi.stubEnv("META_INSTAGRAM_TOKEN", "meta-test-token");
    vi.stubEnv("META_INSTAGRAM_ACCOUNT_ID", "17841400000000000");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ business_discovery: { username: "mimadafesta", media: { data: [] } } }), { status: 200, headers: { "content-type": "application/json" } })));
    await expect(validateMetaBusinessDiscoveryProfile("@mimadafesta")).resolves.toMatchObject({ ok: true, status: 200, username: "mimadafesta" });
    vi.unstubAllGlobals();
  });

  it("rejeita OAuthException 110 e não libera o perfil", async () => {
    vi.stubEnv("META_INSTAGRAM_TOKEN", "meta-test-token");
    vi.stubEnv("META_INSTAGRAM_ACCOUNT_ID", "17841400000000000");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "Invalid user id", code: 110, type: "OAuthException" } }), { status: 400, headers: { "content-type": "application/json" } })));
    await expect(validateMetaBusinessDiscoveryProfile("doloresbarerestaurante")).resolves.toMatchObject({ ok: false, status: 400, username: "doloresbarerestaurante" });
    vi.unstubAllGlobals();
  });

  it("consulta novamente mimadafesta em dry-run em vez de sintetizar Invalid user id", async () => {
    const sourceSpy = vi.spyOn(dbModule, "listEnabledInstagramSources").mockResolvedValue([
      { sourceKey: "instagram:mimadafesta", handle: "mimadafesta", priority: 1, frequencyMinutes: 0, lastSuccessAt: null },
    ] as unknown as Awaited<ReturnType<typeof dbModule.listEnabledInstagramSources>>);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ business_discovery: { username: "mimadafesta", media: { data: [] } } }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("INGESTION_FOCUS_INSTAGRAM", "mimadafesta");
    try {
      const result = await fetchMetaBusinessDiscoveryPostsDetailed("meta-test-token", "account-test", { dryRun: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.transportFailures).toEqual([]);
    } finally {
      sourceSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("Instagram weekend pipeline", () => {
  it("mantém a concorrência de OCR limitada para proteger memória e rate limits", () => {
    expect(INSTAGRAM_OCR_CONCURRENCY).toBeGreaterThan(0);
    expect(INSTAGRAM_OCR_CONCURRENCY).toBeLessThanOrEqual(4);
  });

  it("limita os perfis consultados no Dry-run sem limitar a execução real", () => {
    const targets = Array.from({ length: 15 }, (_, index) => `perfil-${index}`);
    expect(selectDryRunInstagramTargets(targets, true)).toHaveLength(DRY_RUN_INSTAGRAM_PROFILE_LIMIT);
    expect(selectDryRunInstagramTargets(targets, false)).toHaveLength(15);
  });

  beforeEach(async () => {
    process.env.APIFY_DAILY_REQUEST_LIMIT = "100";
    const db = await getDb();
    if (!db) return;
    await db.update(ingestionSources).set({ circuitState: "closed", circuitFailureCount: 0, circuitOpenedAt: null, circuitNextAttemptAt: null, circuitLastError: null }).where(or(eq(ingestionSources.sourceKey, "instagram:curvaosurfhouse"), eq(ingestionSources.sourceKey, "instagram:flamingomusicbar")));
  });
  it("limits the Stories Actor runtime and keeps the payload explicit", () => {
    const previous = process.env.APIFY_ACTOR_MAX_RUNTIME_SECS;
    try {
      delete process.env.APIFY_ACTOR_MAX_RUNTIME_SECS;
      expect(getApifyActorMaxRuntimeSecs()).toBe(45);
      process.env.APIFY_ACTOR_MAX_RUNTIME_SECS = "120";
      expect(getApifyActorMaxRuntimeSecs()).toBe(60);
      process.env.APIFY_ACTOR_MAX_RUNTIME_SECS = "5";
      expect(getApifyActorMaxRuntimeSecs()).toBe(20);
      delete process.env.APIFY_SCRAPE_TYPE;
      expect(buildInstagramStoriesScraperPayload([{ username: "meulugar.bar" }])).toEqual({ targets: ["meulugar.bar"], scrapeType: "stories", maxHighlights: 1, onlyNew: true });
    } finally {
      if (previous === undefined) delete process.env.APIFY_ACTOR_MAX_RUNTIME_SECS;
      else process.env.APIFY_ACTOR_MAX_RUNTIME_SECS = previous;
    }
  });
  it("extrai apenas links públicos suportados e os deduplica", () => {
    expect(extractDiscoverableInstagramLinks("Ingressos: https://www.sympla.com.br/evento/festa/123. https://www.sympla.com.br/evento/festa/123#lote https://instagram.com/p/abc https://example.com/fora")).toEqual(["https://www.sympla.com.br/evento/festa/123"]);
  });

  it("estrutura links de evento da marca via texto e sticker, sem criar permalink de perfil", () => {
    const links = discoverMonitoredBrandEventLinks([
      {
        ownerUsername: "@nossoafterguaruja",
        mediaType: "story",
        caption: "Nosso After — ingressos https://www.ingresse.com/nosso-after-after-oficial-da-txiii-med-unoeste/?utm_source=instagram&fbclid=tracking",
        linkUrls: [{ url: "https://www.ingresse.com/nosso-after-after-oficial-da-txiii-med-unoeste/?utm_medium=story" }],
      },
      { ownerUsername: "outroperfil", mediaType: "story", caption: "https://www.ingresse.com/evento-fora-da-marca/" },
    ], [{ slug: "nosso-after", name: "Nosso After", cities: ["Guarujá", "Santos"], platforms: ["Instagram", "Bilheterias itinerantes"], matchTerms: ["Nosso After", "nossoafterguaruja"] }]);
    expect(links).toEqual([{ canonicalUrl: "https://www.ingresse.com/nosso-after-after-oficial-da-txiii-med-unoeste", username: "nossoafterguaruja", sourceKey: "instagram:nossoafterguaruja", brandName: "Nosso After" }]);
  });

  it("prioriza sticker/CTA nos Stories e recua para o perfil quando não há link externo", () => {
    expect(extractInstagramEventLink({ mediaType: "story", ownerUsername: "meulugar.bar", stickers: [{ url: "https://www.sympla.com.br/evento/rolê/1" }] })).toBe("https://www.sympla.com.br/evento/rolê/1");
    expect(extractInstagramEventLink({ mediaType: "story", ownerUsername: "meulugar.bar", permalink: "https://www.instagram.com/stories/meulugar.bar/123/" })).toBe("https://www.instagram.com/meulugar.bar/");
  });

  it("usa link de bilheteria no Feed e permalink direto como fallback", () => {
    expect(extractInstagramEventLink({ mediaType: "post", shortCode: "abc123" }, "Ingressos: https://blackpass.com.br/evento/role")).toBe("https://blackpass.com.br/evento/role");
    expect(extractInstagramEventLink({ mediaType: "post", shortCode: "abc123" }, "Agenda deste sábado em Santos")).toBe("https://www.instagram.com/p/abc123/");
  });

  it("usa imagem persistida quando disponível e fallback cadastrado quando a mídia falta", async () => {
    vi.spyOn(dbModule, "listActiveVenueCatalog").mockResolvedValue([{ canonicalName: "Arena Club", aliases: ["arena club"], imageUrl: "/venues/arena-club.webp" }] as never);
    await expect(persistInstagramCoverImage("", "Arena Club")).resolves.toBe("/venues/arena-club.webp");
  });

  it("decodifica links l.instagram.com e normaliza os 2 highlights do Actor", () => {
    const eventUrl = "https://articket.com.br/e/7358/sub-plants-halloween";
    expect(decodeInstagramRedirectUrl(`https://l.instagram.com/?u=${encodeURIComponent(eventUrl)}&e=sample`)).toBe(eventUrl);
    expect(extractInstagramRedirectedLinks([`https://l.instagram.com/?u=${encodeURIComponent(eventUrl)}`])).toEqual([eventUrl]);
    const datasetItems = [
      { source_username: "plantssantos", source_user_id: "59533766974", item_type: "highlight", media_id: "4011699950081408074", media_type: "video", taken_at: 1793721600, image_url: "https://cdn.example.test/inside-1.jpg", video_url: "https://cdn.example.test/inside-1.mp4", video_duration: 8, link_urls: [`https://l.instagram.com/?u=${encodeURIComponent(eventUrl)}`], highlight_id: "highlight:17911679562286768", highlight_title: "LISTA" },
      { source_username: "plantssantos", source_user_id: "59533766974", item_type: "highlight", media_id: "4011699614352478881", media_type: "video", taken_at: 1793721600, image_url: "https://cdn.example.test/inside-2.jpg", video_url: "https://cdn.example.test/inside-2.mp4", video_duration: 9, link_urls: [`https://l.instagram.com/?u=${encodeURIComponent("https://www.ingresse.com/evento-plantssantos")}`], highlight_id: "highlight:18103685812586436", highlight_title: "INGRESSOS" },
    ];
    const posts = normalizeInstagramMediaPayload(datasetItems);
    expect(posts).toHaveLength(2);
    expect(posts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "4011699950081408074", mediaType: "highlight", ownerUsername: "plantssantos", highlightTitle: "LISTA", caption: expect.stringContaining(eventUrl), takenAt: 1793721600000 }),
      expect.objectContaining({ id: "4011699614352478881", mediaType: "highlight", ownerUsername: "plantssantos", highlightTitle: "INGRESSOS", caption: expect.stringContaining("https://www.ingresse.com/evento-plantssantos"), takenAt: 1793721600000 }),
    ]));
  });

  it("aplica a trava econômica local: Stories em 24h, um álbum e no máximo 5 mídias por perfil", () => {
    const now = new Date("2026-09-18T12:00:00.000Z");
    const posts = [
      ...Array.from({ length: 4 }, (_, index) => ({ id: `highlight-${index}`, ownerUsername: "meulugar.bar", mediaType: "highlight" as const, timestamp: `2026-09-18T0${index + 1}:00:00.000Z` })),
      { id: "recent-story", ownerUsername: "meulugar.bar", mediaType: "story" as const, timestamp: "2026-09-18T11:00:00.000Z" },
      { id: "old-story", ownerUsername: "meulugar.bar", mediaType: "story" as const, timestamp: "2026-09-16T11:00:00.000Z" },
    ];
    expect(limitInstagramStoriesForCost(posts, now).map(post => post.id)).toEqual(["recent-story", "highlight-3"]);
    const recentStories = Array.from({ length: 6 }, (_, index) => ({ id: `story-${index}`, ownerUsername: "meulugar.bar", mediaType: "story" as const, timestamp: `2026-09-18T${String(11 - index).padStart(2, "0")}:00:00.000Z` }));
    expect(limitInstagramStoriesForCost(recentStories, now).map(post => post.id)).toEqual(["story-0", "story-1", "story-2", "story-3", "story-4"]);
  });

  it("pré-filtra o Actor usando somente sinais recentes da Graph API", () => {
    const now = new Date("2026-09-18T12:00:00.000Z");
    const posts = [
      { ownerUsername: "meulugar.bar", caption: "Agenda de sábado com DJ", timestamp: "2026-09-18T10:00:00.000Z" },
      { ownerUsername: "perfil-inativo", caption: "Agenda de sábado", timestamp: "2026-09-18T10:00:00.000Z" },
      { ownerUsername: "meulugar.bar", caption: "Agenda antiga", timestamp: "2026-09-10T10:00:00.000Z" },
    ];
    expect(hasRecentApifySignal(posts, "meulugar.bar", now)).toBe(true);
    expect(hasRecentApifySignal(posts, "perfil-inativo", now)).toBe(true);
    expect(hasRecentApifySignal(posts, "outro-perfil", now)).toBe(false);
    expect(hasRecentApifySignal(posts, "meulugar.bar", new Date("2026-09-09T12:00:00.000Z"))).toBe(false);
  });

  it("força todos os perfis ativos no Apify sem depender do sinal ou sucesso da Meta", () => {
    const inactiveHandles = new Set(["yellowhouse_santos", "mimadafesta"]);
    const activeHandles = new Set(INSTAGRAM_TARGETS.map(target => target.username).filter(handle => !inactiveHandles.has(handle)));
    const targets = selectInstagramApifyTargets({ posts: [], failedMetaProfiles: activeHandles, forceApifyAll: true, activeHandles });
    expect(targets).toHaveLength(16);
    expect(targets.map(target => target.username)).not.toContain("yellowhouse_santos");
    expect(targets.map(target => target.username)).not.toContain("mimadafesta");
  });

  it("continua o disparo Apify forçado quando as credenciais Meta estão ausentes", async () => {
    const previousToken = process.env.META_INSTAGRAM_TOKEN;
    const previousAccountId = process.env.META_INSTAGRAM_ACCOUNT_ID;
    const inactiveHandles = new Set(["yellowhouse_santos", "mimadafesta"]);
    const activeTargets = INSTAGRAM_TARGETS.filter(target => !inactiveHandles.has(target.username));
    const sourceSpy = vi.spyOn(dbModule, "listEnabledInstagramSources").mockResolvedValue(
      activeTargets.map(target => ({ handle: target.username })) as unknown as Awaited<ReturnType<typeof dbModule.listEnabledInstagramSources>>,
    );
    const apifyModule = await import("./apify-async");
    const dispatchSpy = vi.spyOn(apifyModule, "startAsyncApifyStoriesRun").mockResolvedValue({ accepted: true, runId: 777, actorRunId: "actor-test", status: "QUEUED" });
    try {
      delete process.env.META_INSTAGRAM_TOKEN;
      delete process.env.META_INSTAGRAM_ACCOUNT_ID;
      const result = await fetchInstagramPostsDetailed({ forceApifyAll: true, trigger: "manual" });
      expect(result).toMatchObject({ apifyDispatch: "queued", apifyTargetCount: 16 });
      expect(dispatchSpy).toHaveBeenCalledWith({ trigger: "manual", targets: activeTargets });
    } finally {
      sourceSpy.mockRestore();
      dispatchSpy.mockRestore();
      if (previousToken === undefined) delete process.env.META_INSTAGRAM_TOKEN;
      else process.env.META_INSTAGRAM_TOKEN = previousToken;
      if (previousAccountId === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
      else process.env.META_INSTAGRAM_ACCOUNT_ID = previousAccountId;
    }
  });

  it("sanitizes OCR audit entries for the administrative history", () => {
    const [entry] = buildOcrAuditEntries([{ post: { mediaType: "story", displayUrl: "https://cdn.example.com/story.jpg", url: "https://www.instagram.com/meulugar.bar/", ocrText: "Programação 22h", highlightTitle: "Programação" }, rawText: "Programação 22h\nSantos" }]);
    expect(entry).toEqual({ mediaOrigin: "story", imageUrl: "https://cdn.example.com/story.jpg", sourceUrl: "https://www.instagram.com/meulugar.bar/", highlightTitle: "Programação", ocrText: "Programação 22h", rawText: "Programação 22h\nSantos" });
  });

  it("preserves the Sao Paulo civil day for date-only structured events", () => {
    expect(normalizeStructuredEventDate("2026-08-20").toISOString()).toBe("2026-08-20T15:00:00.000Z");
  });

  it("completa horário padrão e campos secundários sem inventar venue ou cidade", async () => {
    const { normalizeInstagramStructuredEvent, isInstagramDraftCandidate } = await import("./instagram-pipeline");
    const event = normalizeInstagramStructuredEvent({
      title: "Festa de sábado",
      summary: "",
      eventDate: "2030-08-24",
      locationName: "Arena Club",
      address: "",
      city: "Santos",
      category: "balada",
      genre: "funk",
      priceCents: 0,
      imageUrl: "",
      sourceUrl: "https://www.instagram.com/p/arena/",
    });
    expect(event).toMatchObject({ eventDate: "2030-08-24T22:00:00-03:00", summary: "Festa de sábado", address: "" });
    expect(isInstagramDraftCandidate(event, ["outside_target_venue"])).toBe(true);
    expect(isInstagramDraftCandidate(event, ["invalid_genre"])).toBe(false);
  });

  it("mantém a barreira regional mesmo com venue reconhecida", () => {
    expect(validateStructuredInstagramEvent({
      title: "Festa fora da região",
      summary: "Show",
      eventDate: "2030-08-24T22:00:00-03:00",
      locationName: "Arena Club",
      address: "São Paulo",
      city: "São Paulo" as "Santos",
      category: "balada",
      genre: "funk",
      sourceUrl: "https://www.instagram.com/p/fora/",
    }, ["arena club"], new Date("2030-08-20T12:00:00-03:00"))).toContain("outside_target_venue");
  });

  it("accepts broad agenda signals without exact phrase or hashtag requirements", () => {
    expect(hasApprovedAgendaText("Agenda da semana\n#Sexta-Feira")).toBe(true);
    expect(hasApprovedAgendaText("Agenda semanal\n#Sexta-Feira")).toBe(true);
    expect(hasApprovedAgendaText("Agenda da semana\n#sexta-feira")).toBe(true);
    expect(hasApprovedAgendaText("Agenda da semana\n#Domingo")).toBe(true);
    expect(hasApprovedAgendaText("Confira novidades da casa")).toBe(true);
  });

  it("recognizes the regional hashtags without weakening the strict agenda filter", () => {
    expect(hasRegionalHashtag("Agenda da semana #Sexta-Feira #Guarujá")).toBe(true);
    expect(hasRegionalHashtag("Agenda da semana #Sábado #Santos")).toBe(true);
    expect(hasRegionalHashtag("Agenda da semana #Sábado #PraiaGrande")).toBe(false);
    expect(hasApprovedAgendaText("Agenda da semana #Sábado #Guarujá")).toBe(true);
  });

  it("accepts an Instagram profile URL as a valid Story source", () => {
    expect(validateStructuredInstagramEvent({ sourceUrl: "https://www.instagram.com/meulugar.bar/" }, [], new Date("2026-08-28T12:00:00.000Z"))).not.toContain("invalid_source_url");
  });

  it("records specific final validation reasons without exposing raw event content", () => {
    const reasons = validateStructuredInstagramEvent({
      title: "Evento de teste",
      summary: "Resumo",
      eventDate: "2026-08-19T22:00:00.000Z",
      locationName: "Local desconhecido",
      address: "Endereço não verificável",
      city: "São Paulo" as "Santos",
      category: "show",
      genre: "funk",
      priceCents: 0,
      imageUrl: "",
      sourceUrl: "http://example.com/post",
    }, [], new Date("2026-08-20T12:00:00.000Z"));
    expect(reasons).toEqual(expect.arrayContaining(["past_event", "outside_target_venue", "invalid_source_url"]));
    expect(summarizeStructuredRejections([{ index: 0, eventKey: "abc123", reasons, sourceUrlValid: false, eventDateValid: false, venueNormalized: "", cityNormalized: "", eventDateIso: null }])).toMatchObject({ past_event: 1, outside_target_venue: 1, invalid_source_url: 1 });
  });

  it("stores sanitized venue, city and ISO date diagnostics for rejected events", () => {
    const rejection = createStructuredEventRejection({
      title: "Evento",
      eventDate: "2026-08-19T22:00:00.000Z",
      locationName: "  Casa   do   Mar  ",
      city: "Guarujá",
      sourceUrl: "https://www.instagram.com/p/abc/",
    }, 2, ["past_event", "outside_target_venue"]);
    expect(rejection).toMatchObject({
      venueNormalized: "Casa do Mar",
      cityNormalized: "Guarujá",
      eventDateIso: "2026-08-19T22:00:00.000Z",
      eventDateValid: false,
      sourceUrlValid: true,
    });
  });

  it("accepts Ativa House when its Santos alias is active", () => {
    expect(validateStructuredInstagramEvent({
      title: "Ativa House",
      summary: "Show",
      eventDate: "2026-08-20T00:00:00.000Z",
      locationName: "Ativa House",
      address: "Santos",
      city: "Santos",
      category: "show",
      genre: "funk",
      priceCents: 0,
      imageUrl: "",
      sourceUrl: "https://www.instagram.com/p/ativa/",
    }, ["ativa house"], new Date("2026-08-20T12:00:00.000Z"))).toEqual([]);
  });

  it("allows a monitored Instagram brand to publish at a non-aliased venue only when enabled by the caller", () => {
    const event = {
      title: "Nosso After — edição especial",
      summary: "Festa em Guarujá",
      eventDate: "2030-08-21T22:00:00.000Z",
      locationName: "Espaço novo",
      address: "Guarujá",
      city: "Guarujá",
      category: "balada" as const,
      genre: "funk" as const,
      priceCents: 0,
      imageUrl: "",
      sourceUrl: "https://www.instagram.com/p/abc123/",
    };
    const now = new Date("2030-08-20T12:00:00.000Z");
    expect(validateStructuredInstagramEvent(event, [], now)).toContain("outside_target_venue");
    expect(validateStructuredInstagramEvent(event, [], now, true)).toEqual([]);
    expect(validateStructuredInstagramEvent({ ...event, city: "São Paulo" as "Santos" }, [], now, true)).toContain("outside_target_venue");
  });

  it("accepts a future event from an allowed city, venue and Instagram URL", () => {
    expect(validateStructuredInstagramEvent({
      title: "Sexta musical",
      summary: "Show",
      eventDate: "2026-08-21T22:00:00.000Z",
      locationName: "Moby House",
      address: "Santos",
      city: "Santos",
      category: "show",
      genre: "funk",
      priceCents: 0,
      imageUrl: "",
      sourceUrl: "https://www.instagram.com/p/abc123/",
    }, ["moby house"], new Date("2026-08-20T12:00:00.000Z"))).toEqual([]);
  });

  it("accepts only posts from the last five days", () => {
    const now = new Date("2026-08-12T12:00:00.000Z");
    expect(isWithinInstagramLookback({ timestamp: "2026-08-10T12:00:00.000Z" }, now)).toBe(true);
    expect(isWithinInstagramLookback({ timestamp: "2026-08-06T11:59:59.000Z" }, now)).toBe(false);
    expect(isWithinInstagramLookback({ timestamp: "2026-08-13T00:00:00.000Z" }, now)).toBe(false);
  });

  it("keeps all configured accounts as official Meta Business Discovery targets", () => {
    expect(INSTAGRAM_TARGETS.map(target => target.username)).toEqual([
      "ape22afesta", "mobydicksantos", "projac.bar", "meulugar.bar", "nossoafterguaruja", "curvaosurfhouse",
      "flamingomusicbar", "rocketseaclub", "ativahouse", "casa412santos", "verilonguinho",
      "goatclubsantos", "praioguaruja", "botecoalmare", "doloresbarerestaurante", "plantssantos", "yellowhouse_santos", "mimadafesta",
    ]);
    expect(INSTAGRAM_TARGETS.every(target => target.directUrl.startsWith("https://www.instagram.com/"))).toBe(true);
    expect(INSTAGRAM_TARGETS.find(target => target.username === "nossoafterguaruja")).toMatchObject({ name: "Nosso After — Guarujá", city: "Guarujá", directUrl: "https://www.instagram.com/nossoafterguaruja/" });
    expect(getInstagramTargetCity("@nossoafterguaruja")).toBe("Guarujá");
  });

  it("uses a configured Instagram profile city only as fallback and corrects known venue cities", () => {
    expect(resolveInstagramEventCity({ locationName: "Laroc Club", address: "", city: "" }, "Guarujá")).toBe("Guarujá");
    expect(resolveInstagramEventCity({ locationName: "Laroc Club", address: "", city: "Santos" }, "Guarujá")).toBe("Santos");
    expect(resolveInstagramEventCity({ locationName: "Lucky Scope", address: "", city: "Santos" }, "Guarujá")).toBe("Guarujá");
  });

  it("requires the official Meta credentials and never falls back to public collection", async () => {
    delete process.env.META_INSTAGRAM_TOKEN;
    delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    await expect(fetchInstagramPosts()).rejects.toThrow("Missing required environment variable: META_INSTAGRAM_TOKEN");
  });

  it("builds an Apify payload with Stories and Highlights enabled", () => {
    const payload = buildInstagramScraperPayload([{ username: "meulugar.bar", directUrl: "https://www.instagram.com/meulugar.bar/" }]);
    expect(payload).toMatchObject({ stories: true, highlights: true, includeStories: true, includeHighlights: true, usernames: ["meulugar.bar"] });
  });

  it("builds the dedicated Stories Actor payload with the documented fields", () => {
    expect(buildInstagramStoriesScraperPayload([{ username: "meulugar.bar" }])).toEqual({
      targets: ["meulugar.bar"],
      scrapeType: "stories",
      maxHighlights: 1,
      onlyNew: true,
    });
  });

  it("maps the documented Zaver media fields into the internal Story contract", () => {
    const [item] = normalizeInstagramMediaPayload([{ source_username: "meulugar.bar", item_type: "story", media_type: "video", video_url: "https://cdn.example.com/story.mp4", image_url: "https://cdn.example.com/story.jpg", taken_at: "2026-09-16T20:00:00.000Z", expiring_at: "2026-09-17T20:00:00.000Z", accessibility_caption: "Agenda 22h" }]);
    expect(item).toMatchObject({ username: "meulugar.bar", mediaType: "story", imageUrl: "https://cdn.example.com/story.jpg", postedAt: "2026-09-16T20:00:00.000Z", expiresAt: "2026-09-17T20:00:00.000Z", ocrText: "Agenda 22h", isVideo: true });
  });

  it("mantém o permalink do Feed quando o Actor não fornece URL de perfil", () => {
    const [item] = normalizeInstagramMediaPayload([{ source_username: "meulugar.bar", item_type: "post", permalink: "https://www.instagram.com/p/feed123/", shortCode: "feed123", image_url: "https://cdn.example.com/feed.jpg", caption: "Agenda" }]);
    expect(item).toMatchObject({ url: "https://www.instagram.com/p/feed123/", permalink: "https://www.instagram.com/p/feed123/" });
  });

  it("inclui Plants como alvo de Instagram, sem tratá-la como venue", async () => {
    expect(INSTAGRAM_TARGETS).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Plants", username: "plantssantos", directUrl: "https://www.instagram.com/plantssantos/" }),
    ]));
    const { getInstagramTargetByUsername } = await import("./instagram-pipeline");
    expect(getInstagramTargetByUsername("@plantssantos")?.name).toBe("Plants");
  });

  it("cadastra o perfil oficial do APÊ 22 com URL canônica e marca estrita", async () => {
    const { getInstagramTargetByUsername } = await import("./instagram-pipeline");
    expect(getInstagramTargetByUsername("@ape22afesta")).toMatchObject({
      name: "APÊ 22",
      username: "ape22afesta",
      directUrl: "https://www.instagram.com/ape22afesta/",
    });
    expect(DEFAULT_INGESTION_SOURCES).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "instagram:ape22afesta", kind: "instagram", handle: "ape22afesta", url: "https://www.instagram.com/ape22afesta/" }),
    ]));
    expect(DEFAULT_MONITORED_BRANDS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        slug: "ape-22",
        cities: ["Santos", "Guarujá"],
        platforms: ["Instagram", "WeTicket"],
        matchTerms: ["APÊ 22", "APE 22", "APÊ22", "APE22", "ape22afesta", "@ape22afesta"],
      }),
    ]));
  });

  it("filters Highlights to agenda titles and normalizes Story media", () => {
    expect(isAgendaHighlightTitle("Programação")).toBe(true);
    expect(isAgendaHighlightTitle("Cardápio")).toBe(false);
    const story = normalizeInstagramMediaItem({ id: 1, type: "story", imageUrl: "https://img.example/story.jpg", username: "meulugar.bar" });
    expect(story).toMatchObject({ id: "1", mediaType: "story", ownerUsername: "meulugar.bar" });
    expect(normalizeInstagramMediaItem({ type: "highlight", title: "Cardápio", imageUrl: "https://img.example/menu.jpg" })).toBeNull();
    expect(normalizeInstagramMediaPayload({ items: [{ type: "highlight", title: "Agenda da semana", imageUrl: "https://img.example/agenda.jpg" }] })).toEqual([expect.objectContaining({ mediaType: "highlight", highlightTitle: "Agenda da semana" })]);
  });

  it("parses nested Story payloads returned by Apify without losing the media origin", () => {
    const posts = normalizeInstagramMediaPayload({ data: [{ username: "meulugar.bar", stories: [{ id: "story-1", display_url: "https://cdn.example.com/story.jpg", caption: "Hoje no Meu Lugar" }] }] });
    expect(posts).toEqual([expect.objectContaining({ id: "story-1", mediaType: "story", ownerUsername: "meulugar.bar", displayUrl: "https://cdn.example.com/story.jpg" })]);
  });

  it("clamps the Apify sync timeout to a safe configurable range", () => {
    const original = process.env.APIFY_SYNC_TIMEOUT_MS;
    process.env.APIFY_SYNC_TIMEOUT_MS = "12000";
    expect(getApifySyncTimeoutMs()).toBe(60000);
    process.env.APIFY_SYNC_TIMEOUT_MS = "45000";
    expect(getApifySyncTimeoutMs()).toBe(60000);
    process.env.APIFY_SYNC_TIMEOUT_MS = "75000";
    expect(getApifySyncTimeoutMs()).toBe(75000);
    process.env.APIFY_SYNC_TIMEOUT_MS = "120000";
    expect(getApifySyncTimeoutMs()).toBe(90000);
    if (original === undefined) delete process.env.APIFY_SYNC_TIMEOUT_MS; else process.env.APIFY_SYNC_TIMEOUT_MS = original;
  });

  it("maps the real Stories Actor schema and uses thumbnailUrl for video media", () => {
    const posts = normalizeInstagramMediaPayload([
      { type: "story", username: "meulugar.bar", mediaUrl: "https://cdn.example.com/story.jpg", postedAt: "2026-08-28T20:00:00-03:00", expiresAt: "2026-08-29T20:00:00-03:00" },
      { type: "story", isVideo: true, username: "curvaosurfhouse", mediaUrl: "https://cdn.example.com/story.mp4", thumbnailUrl: "https://cdn.example.com/story-thumb.jpg", postedAt: "2026-08-28T21:00:00-03:00", expiresAt: "2026-08-29T21:00:00-03:00" },
    ]);
    expect(posts).toEqual([
      expect.objectContaining({ mediaType: "story", ownerUsername: "meulugar.bar", url: "https://www.instagram.com/meulugar.bar/", displayUrl: "https://cdn.example.com/story.jpg", timestamp: "2026-08-28T20:00:00-03:00", postedAt: "2026-08-28T20:00:00-03:00", expiresAt: "2026-08-29T20:00:00-03:00" }),
      expect.objectContaining({ mediaType: "story", ownerUsername: "curvaosurfhouse", displayUrl: "https://cdn.example.com/story-thumb.jpg", thumbnailUrl: "https://cdn.example.com/story-thumb.jpg", isVideo: true }),
    ]);
    expect(resolveInstagramVisualUrl(posts[1]!)).toBe("https://cdn.example.com/story-thumb.jpg");
  });

  it("sends Story and Highlight images to OCR even when a caption exists", () => {
    expect(shouldExtractInstagramMediaOcr({ mediaType: "story" }, "Legenda curta", "https://cdn.example.com/story.jpg")).toBe(true);
    expect(shouldExtractInstagramMediaOcr({ mediaType: "highlight" }, "Agenda", "https://cdn.example.com/highlight.jpg")).toBe(true);
    expect(shouldExtractInstagramMediaOcr({ mediaType: "post" }, "Legenda curta", "https://cdn.example.com/post.jpg")).toBe(false);
    expect(shouldExtractInstagramMediaOcr({ mediaType: "post" }, "", "https://cdn.example.com/post.jpg")).toBe(true);
  });

  it("creates a valid Meu Lugar sandbox Story with OCR text for Vision", () => {
    const story = createMeuLugarSandboxStoryMock("2030-08-14");
    expect(story).toMatchObject({ ownerUsername: "meulugar.bar", mediaType: "story", displayUrl: expect.stringMatching(/^https:\/\//), ocrText: expect.stringContaining("Programação") });
  });

  it("sends Story artwork to Vision and returns the OCR text", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "Meu Lugar · Sexta · 22h · Santos" } }] }), { status: 200, headers: { "content-type": "application/json" } }));
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      await expect(extractOcrText("data:image/png;base64,AA==")).resolves.toContain("Meu Lugar");
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("chat/completions"), expect.objectContaining({ method: "POST", body: expect.stringContaining("image_url") }));
    } finally { globalThis.fetch = originalFetch; }
  });

  it("envia URL pública diretamente ao Vision sem baixar a imagem para a RAM", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "Sábado 22h Santos" } }] }), { status: 200, headers: { "content-type": "application/json" } }));
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      await expect(extractOcrText("https://cdn.example.com/story.jpg")).resolves.toContain("Sábado");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain("https://cdn.example.com/story.jpg");
    } finally { globalThis.fetch = originalFetch; }
  });

  it("fragmenta a extração estruturada em lotes de 18 posts", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ events: [] }) } }] }), { status: 200, headers: { "content-type": "application/json" } })));
    const posts = Array.from({ length: 19 }, (_, index) => ({ post: { url: `https://www.instagram.com/p/post-${index}/`, ownerUsername: "meulugar.bar", mediaType: "story" as const }, rawText: `Evento ${index}` }));
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-openai-key";
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      await expect(extractStructuredEventsForTest("2026-09-18", posts)).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain("Evento 17");
      expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain("Evento 18");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey;
    }
  });

  it("classifies a global Apify timeout separately from a profile failure", async () => {
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.APIFY_API_TOKEN;
    process.env.APIFY_API_TOKEN = "production-token-for-test";
    process.env.APIFY_SYNC_TIMEOUT_MS = "60000";
    globalThis.fetch = vi.fn().mockRejectedValue(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })) as typeof fetch;
    try {
      const result = await fetchApifyStoriesAndHighlights({ dryRun: true });
      expect(result.transportFailures).toEqual([expect.objectContaining({ username: "apify-collector", status: 0, kind: "actor_timeout", message: "Timeout de conexão com o coletor Apify após 60000 ms." })]);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.APIFY_API_TOKEN; else process.env.APIFY_API_TOKEN = originalToken;
      delete process.env.APIFY_SYNC_TIMEOUT_MS;
    }
  });

  it("preserves the sanitized provider message for an Apify quota failure", async () => {
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.APIFY_API_TOKEN;
    process.env.APIFY_API_TOKEN = "production-token-for-test";
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { type: "platform-feature-disabled", message: "Monthly usage hard limit exceeded" } }), { status: 403, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const result = await fetchApifyStoriesAndHighlights({ dryRun: true });
      expect(result.posts).toEqual([]);
      expect(result.transportFailures).toEqual([expect.objectContaining({ status: 403, kind: "quota", message: "Cota mensal do Apify excedida; renove a quota ou injete um token com limite disponível." })]);
      expect(result.providerIssue).toEqual({ code: "APIFY_QUOTA_EXCEEDED", status: 403, message: "Cota mensal do Apify excedida; renove a quota ou injete um token com limite disponível." });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.APIFY_API_TOKEN; else process.env.APIFY_API_TOKEN = originalToken;
    }
  });

  it("returns no remote Stories when the optional Apify token is absent", async () => {
    const originalToken = process.env.APIFY_API_TOKEN;
    delete process.env.APIFY_API_TOKEN;
    try { await expect(fetchInstagramStories()).resolves.toEqual([]); }
    finally { if (originalToken) process.env.APIFY_API_TOKEN = originalToken; }
  });

  it("classifies only supported transport/session failures for graceful degradation", () => {
    expect(isInstagramTransportFailure(403, "Forbidden")).toBe(true);
    expect(isInstagramTransportFailure(502, "invalid proxy response")).toBe(true);
    expect(isInstagramTransportFailure(400, "permission denied")).toBe(false);
  });

  it("extrai a mensagem original da Graph API sem presumir token expirado", () => {
    expect(extractMetaGraphErrorMessage(JSON.stringify({ error: { message: "Unsupported get request for this profile", type: "OAuthException", code: 100 } }), 400))
      .toBe("Meta Graph API HTTP 400: Unsupported get request for this profile (OAuthException, code 100)");
  });

  it.each([
    [JSON.stringify({ error: { message: "Unsupported get request for this profile", type: "OAuthException", code: 100 } }), "meta_request_rejected"],
    [JSON.stringify({ error: { message: "Error validating access token", type: "OAuthException", code: 190 } }), "proxy_or_session"],
  ] as const)("interrompe o restante dos perfis após um erro Graph 400 compartilhado", async (errorBody, expectedKind) => {
    const originalFetch = globalThis.fetch;
    const originalMetaToken = process.env.META_INSTAGRAM_TOKEN;
    const originalAccountId = process.env.META_INSTAGRAM_ACCOUNT_ID;
    const originalFocus = process.env.INGESTION_FOCUS_INSTAGRAM;
    process.env.META_INSTAGRAM_TOKEN = "test-meta-token";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "17841438723866203";
    delete process.env.INGESTION_FOCUS_INSTAGRAM;
    const sourceLookup = vi.spyOn(dbModule, "listEnabledInstagramSources").mockResolvedValue([
      { sourceKey: "instagram:mobydicksantos", handle: "mobydicksantos", priority: 1, frequencyMinutes: 0, lastSuccessAt: null },
      { sourceKey: "instagram:projac.bar", handle: "projac.bar", priority: 2, frequencyMinutes: 0, lastSuccessAt: null },
    ] as never);
    const fetchMock = vi.fn().mockResolvedValue(new Response(errorBody, { status: 400, headers: { "content-type": "application/json" } }));
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const result = await fetchInstagramPostsDetailed({ dryRun: true });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(result.transportFailures).toEqual(expect.arrayContaining([
        expect.objectContaining({ username: "mobydicksantos", status: 400, kind: expectedKind }),
      ]));
    } finally {
      globalThis.fetch = originalFetch;
      sourceLookup.mockRestore();
      if (originalMetaToken === undefined) delete process.env.META_INSTAGRAM_TOKEN; else process.env.META_INSTAGRAM_TOKEN = originalMetaToken;
      if (originalAccountId === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID; else process.env.META_INSTAGRAM_ACCOUNT_ID = originalAccountId;
      if (originalFocus === undefined) delete process.env.INGESTION_FOCUS_INSTAGRAM; else process.env.INGESTION_FOCUS_INSTAGRAM = originalFocus;
    }
  });

  it("degrades an expired Meta token without starting Apify in dry-run", async () => {
    const originalFetch = globalThis.fetch;
    const originalMetaToken = process.env.META_INSTAGRAM_TOKEN;
    const originalAccountId = process.env.META_INSTAGRAM_ACCOUNT_ID;
    const originalApifyToken = process.env.APIFY_API_TOKEN;
    process.env.META_INSTAGRAM_TOKEN = "expired-meta-token";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "17841438723866203";
    process.env.APIFY_API_TOKEN = "test-apify-token";
    process.env.INGESTION_FORCE_INSTAGRAM = "1";
    process.env.INGESTION_FOCUS_INSTAGRAM = "projac.bar";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { type: "OAuthException", message: "Error validating access token: Session has expired" } }), { status: 400, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } }));
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      expect(isMetaCredentialFailure(400, "OAuthException: access token has expired")).toBe(true);
      const result = await fetchInstagramPostsDetailed({ dryRun: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.posts).toEqual([]);
      expect(result.apifyDispatch).toBe("dry_run_prefilter");
      expect(result.transportFailures).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 400, message: expect.stringContaining("Meta Graph API HTTP 400") }),
      ]));
    } finally {
      globalThis.fetch = originalFetch;
      if (originalMetaToken === undefined) delete process.env.META_INSTAGRAM_TOKEN; else process.env.META_INSTAGRAM_TOKEN = originalMetaToken;
      if (originalAccountId === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID; else process.env.META_INSTAGRAM_ACCOUNT_ID = originalAccountId;
      if (originalApifyToken === undefined) delete process.env.APIFY_API_TOKEN; else process.env.APIFY_API_TOKEN = originalApifyToken;
      delete process.env.INGESTION_FORCE_INSTAGRAM;
      delete process.env.INGESTION_FOCUS_INSTAGRAM;
    }
  });

  it("resets the request context and continues across profiles on 403/502", async () => {
    const originalFetch = globalThis.fetch;
    process.env.META_INSTAGRAM_TOKEN = "test-meta-token";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "17841438723866203";
    process.env.INGESTION_FORCE_INSTAGRAM = "1";
    process.env.INGESTION_FOCUS_INSTAGRAM = "curvaosurfhouse";
    const before = getInstagramSessionGeneration();
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "invalid proxy response" } }), { status: 403 }));
    try {
      const forbidden = await fetchInstagramPostsDetailed();
      expect(forbidden.posts).toEqual([]);
      expect(forbidden.transportFailures).toEqual(expect.arrayContaining([expect.objectContaining({ status: 403, kind: "proxy_or_session" })]));
      process.env.INGESTION_FOCUS_INSTAGRAM = "flamingomusicbar";
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "invalid proxy response" } }), { status: 502 }));
      const badGateway = await fetchInstagramPostsDetailed();
      expect(badGateway.posts).toEqual([]);
      expect(badGateway.transportFailures).toEqual(expect.arrayContaining([expect.objectContaining({ status: 502, kind: "proxy_or_session" })]));
      expect(getInstagramSessionGeneration()).toBeGreaterThan(before);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.INGESTION_FORCE_INSTAGRAM;
      delete process.env.INGESTION_FOCUS_INSTAGRAM;
    }
  });

  it("isolates an official Graph API error and still returns the Apify stage result", async () => {
    const originalFetch = globalThis.fetch;
    const previousApifyToken = process.env.APIFY_API_TOKEN;
    process.env.META_INSTAGRAM_TOKEN = "test-meta-token";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "17841438723866203";
    delete process.env.APIFY_API_TOKEN;
    process.env.INGESTION_FORCE_INSTAGRAM = "1";
    process.env.INGESTION_FOCUS_INSTAGRAM = "projac.bar";
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 10, message: "OAuthException: The access token has expired" } }), { status: 400 }));
    try {
      const result = await fetchInstagramPostsDetailed({ dryRun: true });
      expect(result.posts).toEqual([]);
      expect(result.transportFailures).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 400, kind: "proxy_or_session", message: "Meta Graph API HTTP 400: OAuthException: The access token has expired (code 10)" }),
      ]));
    } finally {
      globalThis.fetch = originalFetch;
      if (previousApifyToken === undefined) delete process.env.APIFY_API_TOKEN;
      else process.env.APIFY_API_TOKEN = previousApifyToken;
      delete process.env.INGESTION_FORCE_INSTAGRAM;
      delete process.env.INGESTION_FOCUS_INSTAGRAM;
    }
  }, 15000);
});
