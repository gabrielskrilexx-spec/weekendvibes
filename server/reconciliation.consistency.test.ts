import { describe, expect, it } from "vitest";
import { buildSourceReconciliationForTest, normalizeIngestionCountsForTest } from "./ingestion-reports";
import { reconcileIngestionResult } from "./reconciliation";

describe("consistência dos contadores de ingestão", () => {
  it("limita filtered ao espaço restante após read, persistidos e duplicados", () => {
    const result = reconcileIngestionResult({ read: 108, filtered: 111, persisted: 0 });
    expect(result.counts.filtered).toBe(108);
    expect(result.consistent).toBe(false);
    expect(result.issues).toContain("filtered_exceeds_read");
  });

  it("não soma o filtered bruto de um run inconsistente no relatório por fonte", () => {
    expect(buildSourceReconciliationForTest([
      { sourceKey: "public:articket", importedCount: 0, details: { read: 108, filtered: 111, persisted: 0 } },
    ])).toEqual([expect.objectContaining({ sourceKey: "public:articket", read: 108, filtered: 108, persisted: 0, runs: 1 })]);
  });

  it("usa o bloco de reconciliação persistido como fonte canônica dos contadores", () => {
    const counts = normalizeIngestionCountsForTest({
      counts: { read: 39, filtered: 38, persisted: 1 },
      importedCount: 1,
      details: {
        reconciliation: {
          counts: { read: 39, filtered: 37, persisted: 1 },
          duplicates: 1,
          consistent: false,
          issues: ["degraded_run_persisted_events"],
        },
      },
    });
    expect(counts).toMatchObject({ read: 39, filtered: 37, persisted: 1 });
    expect(counts.filtered).toBeLessThanOrEqual(counts.read);
  });
});
