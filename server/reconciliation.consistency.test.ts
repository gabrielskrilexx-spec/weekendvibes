import { describe, expect, it } from "vitest";
import { buildSourceReconciliationForTest } from "./ingestion-reports";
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
});
