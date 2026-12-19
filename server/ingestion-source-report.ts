export type IngestionSourceReportSummary = {
  sourceKey: string;
  message: string;
};

function count(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

function collectSourceReports(value: unknown, output: unknown[], depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSourceReports(item, output, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.sourceReports)) output.push(...record.sourceReports);
  for (const [key, child] of Object.entries(record)) {
    if (key !== "sourceReports") collectSourceReports(child, output, depth + 1);
  }
}

export function buildIngestionSourceReportSummaries(details: unknown): IngestionSourceReportSummary[] {
  const reports: unknown[] = [];
  collectSourceReports(details, reports);
  return reports
    .filter((report): report is Record<string, unknown> => Boolean(report) && typeof report === "object" && !Array.isArray(report))
    .flatMap(report => {
      const sourceKey = typeof report.sourceKey === "string" ? report.sourceKey.trim().slice(0, 255) : "";
      if (!sourceKey) return [];
      const errors = Array.isArray(report.errors) ? report.errors.length : 0;
      const message = `${errors > 0 ? "Coleta parcial" : "Coleta concluída"}: ${count(report.read)} lidos, ${count(report.added)} novos, ${count(report.updated)} atualizados, ${count(report.ignored ?? report.filtered)} ignorados; ${errors} erro(s).`;
      return [{ sourceKey, message: message.slice(0, 1000) }];
    });
}

function parseDetails(details: unknown) {
  if (typeof details !== "string") return details;
  try { return JSON.parse(details) as unknown; } catch { return undefined; }
}

/** Counts consecutive failed runs per source, newest first; absent sources do not break a streak. */
export function getConsecutiveSourceFailureCounts(runs: readonly { details: unknown }[]) {
  const counts = new Map<string, number>();
  const streakEnded = new Set<string>();
  for (const run of runs) {
    const reports: unknown[] = [];
    collectSourceReports(parseDetails(run.details), reports);
    const failuresBySource = new Map<string, boolean>();
    for (const report of reports) {
      if (!report || typeof report !== "object" || Array.isArray(report)) continue;
      const record = report as Record<string, unknown>;
      const sourceKey = typeof record.sourceKey === "string" ? record.sourceKey.trim().slice(0, 255) : "";
      if (!sourceKey) continue;
      const failed = (Array.isArray(record.errors) && record.errors.length > 0) || record.status === "failed" || record.status === "partial";
      failuresBySource.set(sourceKey, (failuresBySource.get(sourceKey) ?? false) || failed);
    }
    failuresBySource.forEach((failed, sourceKey) => {
      if (streakEnded.has(sourceKey)) return;
      if (failed) counts.set(sourceKey, (counts.get(sourceKey) ?? 0) + 1);
      else streakEnded.add(sourceKey);
    });
  }
  return counts;
}
