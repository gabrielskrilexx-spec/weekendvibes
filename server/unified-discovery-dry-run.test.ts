import { describe, expect, it, vi } from "vitest";
import {
  UNIFIED_DISCOVERY_SOURCES,
  matchUnifiedCandidateToExistingEvent,
  parseUnifiedDiscoveryPage,
  runUnifiedDiscoveryDryRun,
} from "./unified-discovery-dry-run";

const source = UNIFIED_DISCOVERY_SOURCES[2];

const fixture = `
<html>
  <head>
    <title>Eventos em Guarujá</title>
    <meta property="og:title" content="Eventos em Guarujá" />
    <meta property="og:image" content="https://cdn.example/guaruja.jpg" />
  </head>
  <body>
    <article>
      <a href="/evento/laroc-guaruja-apresenta-mochakk/?utm_source=chatgpt.com">
        <img src="https://cdn.example/mochakk.jpg" alt="Arte oficial" />
        <h3>Laroc Guarujá apresenta: Mochakk</h3>
        Sábado, 2 de janeiro de 2027 · Laroc Club Guarujá · Guarujá, SP · 16h · Eletrônica · Ver ingressos
        <a href="https://www.ingresse.com/laroc-guaruja-apresenta-mochakk-2027/?utm_source=aggregator">Comprar ingresso</a>
      </a>
    </article>
    <article>
      <a href="/evento/festa-fora-da-allowlist/">
        <h3>Festa sem venue oficial</h3>
        Sexta, 9 de janeiro de 2027 · Casa Mônaco · Guarujá, SP · 22h · Funk
      </a>
    </article>
  </body>
</html>`;

describe("unified discovery dry-run", () => {
  it("extrai campos visíveis, OpenGraph, bilheteria canônica e remove UTM", () => {
    const [candidate] = parseUnifiedDiscoveryPage(fixture, source, new Date("2026-12-01T12:00:00Z"));
    expect(candidate).toMatchObject({
      title: "Laroc Guarujá apresenta: Mochakk",
      eventDate: "2027-01-02",
      startTime: "16:00",
      city: "Guarujá",
      venue: "Laroc Club",
      genreEvidence: ["eletrônica"],
      ticketUrl: "https://www.ingresse.com/laroc-guaruja-apresenta-mochakk-2027/",
      sourceUrl: "https://ondecompraringresso.com.br/evento/laroc-guaruja-apresenta-mochakk/",
      imageUrl: "https://cdn.example/mochakk.jpg",
    });
    expect(candidate.status).toBeUndefined();
  });

  it("marca venues fora da allowlist para descarte e não os torna elegíveis", async () => {
    const reports = await runUnifiedDiscoveryDryRun({
      existingEvents: [],
      fetcher: vi.fn().mockResolvedValue({ status: 200, url: source.url, html: fixture }),
      now: new Date("2026-12-01T12:00:00Z"),
    });
    const report = reports.sources.find(item => item.listUrl === source.url)!;
    expect(report.counters).toMatchObject({ read: 2, eligible: 1, outsideTargetVenue: 1, duplicate: 0, ticketUrlFound: 1 });
    expect(report.telemetryStatus).toBe("read_ok");
    expect(report.candidates.find(item => item.title === "Festa sem venue oficial")).toMatchObject({ status: "outsideTargetVenue" });
    expect(reports.writes).toBe(0);
  });

  it("classifica um candidato como duplicata do evento publicado pelo link oficial", () => {
    const [candidate] = parseUnifiedDiscoveryPage(fixture, source, new Date("2026-12-01T12:00:00Z"));
    const match = matchUnifiedCandidateToExistingEvent(candidate, [{
      id: 84,
      title: "Laroc Guarujá apresenta: Mochakk",
      eventDate: new Date("2027-01-02T16:00:00-03:00"),
      city: "Guarujá",
      locationName: "Laroc Club Guarujá",
      sourceUrl: "https://www.ingresse.com/laroc-guaruja-apresenta-mochakk-2027/",
    }]);
    expect(match?.id).toBe(84);
  });

  it("registra bloqueio Cloudflare como 403_blocked sem mascarar como agenda vazia", async () => {
    const reports = await runUnifiedDiscoveryDryRun({
      existingEvents: [],
      fetcher: vi.fn().mockResolvedValue({ status: 403, url: UNIFIED_DISCOVERY_SOURCES[0].url, html: "blocked" }),
    });
    expect(reports.sources).toHaveLength(4);
    expect(reports.sources.every(report => report.telemetryStatus === "403_blocked")).toBe(true);
    expect(reports.sources.every(report => report.errors[0] === "upstream_http_403")).toBe(true);
    expect(reports.writes).toBe(0);
  });

  it("descarta data sem horário e evento já passado antes da deduplicação", async () => {
    const noTimeFixture = fixture.replace(" · 16h · Eletrônica", " · Eletrônica");
    const reports = await runUnifiedDiscoveryDryRun({
      existingEvents: [],
      fetcher: vi.fn().mockResolvedValue({ status: 200, url: source.url, html: noTimeFixture }),
      now: new Date("2027-01-03T12:00:00-03:00"),
    });
    const report = reports.sources.find(item => item.listUrl === source.url)!;
    expect(report.counters.eligible).toBe(0);
    expect(report.counters.invalidStructuredEvent).toBeGreaterThan(0);
    expect(report.candidates.some(item => item.status === "invalidStructuredEvent")).toBe(true);
    expect(report.candidates.some(item => item.status === "eligible")).toBe(false);
  });
});
