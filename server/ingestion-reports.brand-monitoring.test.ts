import { describe, expect, it } from "vitest";
import { aggregateBrandMonitoringMetrics } from "./ingestion-reports";

describe("aggregateBrandMonitoringMetrics", () => {
  const now = new Date("2026-12-19T21:00:00.000Z");
  const brands = [
    { id: 2, name: "Plants", slug: "plants-santos", platforms: ["Instagram", "Gandaya"], cities: ["Santos", "Guarujá"], matchTerms: ["Plants", "plantssantos", "@plantssantos"], isActive: 1 },
    { id: 1, name: "Nosso After", slug: "nosso-after", platforms: ["Instagram", "Bilheterias itinerantes"], cities: ["Guarujá", "Santos"], matchTerms: ["nossoafterguaruja"], isActive: 1 },
  ];

  it("retains active brands, maps prefixed source types, and includes detected connectors even if not configured", () => {
    const rows = [
      { title: "Plants — edição verão", sourceUrl: "https://www.instagram.com/p/plants-verao", city: "Santos", eventDate: new Date("2026-12-10T22:00:00-03:00"), sourceType: "instagram_story", createdAt: new Date("2026-11-01T00:00:00Z"), updatedAt: new Date("2026-11-02T00:00:00Z") },
      { title: "Plants — outra cidade", sourceUrl: null, city: "São Paulo", eventDate: new Date("2026-12-11T22:00:00-03:00"), sourceType: "instagram_story", createdAt: new Date("2026-11-01T00:00:00Z"), updatedAt: new Date("2026-11-01T00:00:00Z") },
      { title: "Plants — bilheteria descoberta", sourceUrl: null, city: "Santos", eventDate: new Date("2026-12-12T22:00:00-03:00"), sourceType: "public:zig", createdAt: new Date("2026-11-01T00:00:00Z"), updatedAt: new Date("2026-11-01T00:00:00Z") },
      { title: "Nosso After — Guarujá", sourceUrl: "https://instagram.com/p/after", city: "Guarujá", eventDate: new Date("2026-12-13T22:00:00-03:00"), sourceType: "instagram_story", createdAt: new Date("2026-11-03T00:00:00Z"), updatedAt: new Date("2026-11-03T00:00:00Z") },
    ];

    expect(aggregateBrandMonitoringMetrics(brands, rows, new Date("2026-12-01T00:00:00Z"))).toEqual([
      expect.objectContaining({ id: 2, name: "Plants", slug: "plants-santos", platforms: ["Instagram", "Gandaya", "Zig"], cities: ["Santos", "Guarujá"], matchTerms: ["Plants", "plantssantos", "@plantssantos"], isActive: true, editionsDetected: 2, rescrapes: 1, latestEditionDate: "2026-12-13T01:00:00.000Z", lastDetectedAt: "2026-11-02T00:00:00.000Z" }),
      expect.objectContaining({ id: 1, name: "Nosso After", slug: "nosso-after", isActive: true, editionsDetected: 1, rescrapes: 0, latestEditionDate: "2026-12-14T01:00:00.000Z", lastDetectedAt: "2026-11-03T00:00:00.000Z" }),
    ]);
  });

  it("counts APÊ 22, OSUCO and Mimada across Gandaya and manual import without schema changes", () => {
    const monitoredBrands = [
      { id: 7, name: "APÊ 22", slug: "ape-22", platforms: ["Instagram", "WeTicket"], cities: ["Santos", "Guarujá"], matchTerms: ["APÊ 22", "ape22afesta"], isActive: 1 },
      { id: 8, name: "OSUCO", slug: "osuco", platforms: ["Zig"], cities: ["Santos", "Guarujá"], matchTerms: ["OSUCO", "O SUCO"], isActive: 1 },
      { id: 5, name: "Mimada Festa", slug: "mimada-festa", platforms: ["Zig", "Sympla"], cities: ["Santos", "Guarujá"], matchTerms: ["Mimada Festa", "MimadaFesta"], isActive: 1 },
    ];
    const base = { createdAt: new Date("2026-12-18T12:00:00Z"), updatedAt: new Date("2026-12-18T12:00:00Z"), isPublished: 1, isArchived: 0 };
    const rows = [
      { ...base, title: "APÊ 22 DE VERÃO", description: "", sourceUrl: "https://gandaya.dance/events/ape-22", city: "Santos", eventDate: new Date("2026-12-20T05:00:00Z"), sourceType: "public:gandaya" },
      { ...base, title: "Osuco Natalino", description: "", sourceUrl: "https://zig.tickets/eventos/osuco-natalino", city: "Santos", eventDate: new Date("2026-12-24T04:00:00Z"), sourceType: "public:zig" },
      { ...base, title: "Mimada Casa 412", description: "Mimada Festa", sourceUrl: "https://gandaya.dance/events/mimada-casa-412", city: "Santos", eventDate: new Date("2026-12-26T04:00:00Z"), sourceType: "public:gandaya" },
      { ...base, title: "Mimada Festa — edição manual", description: "", sourceUrl: null, city: "Santos", eventDate: new Date("2026-12-27T04:00:00Z"), sourceType: "manual-review" },
      { ...base, title: "Mimada rascunho", description: "", sourceUrl: null, city: "Santos", eventDate: new Date("2026-12-28T04:00:00Z"), sourceType: "public:gandaya", isPublished: 0 },
      { ...base, title: "Mimada arquivado", description: "", sourceUrl: null, city: "Santos", eventDate: new Date("2026-12-29T04:00:00Z"), sourceType: "public:gandaya", isArchived: 1 },
      { ...base, title: "Mimada evento passado", description: "", sourceUrl: null, city: "Santos", eventDate: new Date("2026-12-18T04:00:00Z"), sourceType: "public:gandaya" },
    ];

    const result = aggregateBrandMonitoringMetrics(monitoredBrands, rows, now);
    expect(result).toEqual([
      expect.objectContaining({ slug: "ape-22", editionsDetected: 1, platforms: ["Instagram", "WeTicket", "Gandaya"], latestEditionDate: "2026-12-20T05:00:00.000Z" }),
      expect.objectContaining({ slug: "osuco", editionsDetected: 1, platforms: ["Zig"], latestEditionDate: "2026-12-24T04:00:00.000Z" }),
      expect.objectContaining({ slug: "mimada-festa", editionsDetected: 2, platforms: ["Zig", "Sympla", "Gandaya", "Importação manual"], latestEditionDate: "2026-12-27T04:00:00.000Z" }),
    ]);
  });

  it("returns zeroed metrics for newly monitored brands", () => {
    expect(aggregateBrandMonitoringMetrics([brands[0]], [], now)).toEqual([
      { id: 2, name: "Plants", slug: "plants-santos", platforms: ["Instagram", "Gandaya"], cities: ["Santos", "Guarujá"], matchTerms: ["Plants", "plantssantos", "@plantssantos"], isActive: true, editionsDetected: 0, rescrapes: 0, latestEditionDate: null, lastDetectedAt: null },
    ]);
  });
});
