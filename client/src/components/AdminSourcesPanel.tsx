import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, CircleHelp, Clock3, Copy, Download, Loader2, Power, RefreshCw, Save, SlidersHorizontal, X } from "lucide-react";
import { toast as sonnerToast } from "sonner";
import { trpc } from "@/lib/trpc";
import { postAdminJson } from "@/lib/admin-rest";
import { friendlyAdminErrorMessage } from "@/lib/adminFeedback";
import OperationalTimelineDialog from "./OperationalTimelineDialog";
import SourceKpiGrid from "./SourceKpiGrid";
import TelemetryChart from "./TelemetryChart";
import { useAdminSources, type FailureFilter } from "@/hooks/useAdminSources";

const frequencyOptions = [
  { value: 1440, label: "Diária" },
  { value: 10080, label: "Semanal" },
  { value: 20160, label: "A cada 14 dias" },
];

function formatLastSuccess(value: string | Date | null) {
  if (!value) return "Ainda não executada";
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function formatTimestamp(value: string | Date | null) {
  if (!value) return "Ainda não registrada";
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function classifyFailure(source: { lastMessage?: string | null; lastFailureReason?: string | null; lastHttpStatus?: number | null }) {
  const text = `${source.lastMessage ?? ""} ${source.lastFailureReason ?? ""}`.toLowerCase();
  if (source.lastHttpStatus === 403 || /waf|cloudflare|akamai|bloqueado/.test(text)) return "waf" as const;
  if (/code 110|invalid user id|id inválido|desconectado da meta/.test(text)) return "meta110" as const;
  if (/timeout|timed out|network|rede|econn|socket|fetch failed/.test(text) || source.lastHttpStatus === 408 || source.lastHttpStatus === 504) return "network" as const;
  return "all" as const;
}

function nextAttemptFor(source: { circuitState: string; circuitNextAttemptAt?: string | Date | null; lastAttemptAt?: string | Date | null; frequencyMinutes: number }) {
  if (source.circuitState !== "open" && source.circuitState !== "half_open") return null;
  if (source.circuitNextAttemptAt) return new Date(source.circuitNextAttemptAt);
  if (source.lastAttemptAt) return new Date(new Date(source.lastAttemptAt).getTime() + source.frequencyMinutes * 60_000);
  return null;
}

function trendLabel(trend: { percentage: number; direction: "up" | "down" | "flat" } | undefined) {
  if (!trend) return "Comparativo indisponível";
  const arrow = trend.direction === "up" ? "↑" : trend.direction === "down" ? "↓" : "→";
  return `${arrow} ${Math.abs(trend.percentage)}% vs período anterior`;
}

function trendClass(trend: { direction: "up" | "down" | "flat" } | undefined, inverse = false) {
  if (!trend || trend.direction === "flat") return "text-zinc-400";
  const positive = inverse ? trend.direction === "down" : trend.direction === "up";
  return positive ? "text-emerald-200" : "text-rose-200";
}

function syncStatusLabel(status: string) {
  return status === "running" ? "Em execução" : status === "succeeded" ? "Concluída" : status === "failed" ? "Falhou" : status === "partial" ? "Parcial" : status;
}

export function ape22SyncPresentation(input: { queryLoading: boolean; queryError: boolean; latestStatus?: string; sourceStatus?: string | null }) {
  if (input.queryLoading) return { label: "Consultando", className: "border-sky-300/30 bg-sky-400/10 text-sky-100", icon: "loading" as const };
  if (input.queryError) return { label: "Indisponível", className: "border-rose-300/30 bg-rose-400/10 text-rose-100", icon: "error" as const };
  const status = input.latestStatus ?? input.sourceStatus ?? "never";
  if (status === "running") return { label: "Sincronizando", className: "border-sky-300/30 bg-sky-400/10 text-sky-100", icon: "loading" as const };
  if (status === "succeeded") return { label: "Sincronizada", className: "border-emerald-300/30 bg-emerald-400/10 text-emerald-100", icon: "success" as const };
  if (status === "partial") return { label: "Parcial", className: "border-amber-300/30 bg-amber-400/10 text-amber-100", icon: "partial" as const };
  if (status === "failed") return { label: "Falhou", className: "border-rose-300/30 bg-rose-400/10 text-rose-100", icon: "error" as const };
  return { label: "Aguardando sincronização", className: "border-zinc-300/20 bg-zinc-400/10 text-zinc-300", icon: "idle" as const };
}

export function syncTooltipLabel(input: { startedAt?: string | Date | null; finishedAt?: string | Date | null; lastAttemptAt?: string | Date | null; lastSuccessAt?: string | Date | null }) {
  const timestamp = input.finishedAt ?? input.startedAt ?? input.lastAttemptAt ?? input.lastSuccessAt;
  if (!timestamp) return "Última sincronização: ainda não registrada";
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "Última sincronização: data indisponível";
  return `Última sincronização: ${date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}`;
}

export default function AdminSourcesPanel() {
  const { openOnly, setOpenOnly, failureFilter, setFailureFilter, periodFilter, setPeriodFilter, graphPeriod, setGraphPeriod, sources, sourceSummary, consolidatedReport, consolidatedCsvExport, executiveReport, mockSettings } = useAdminSources();
  const utils = trpc.useUtils();
  const syncStatuses = trpc.ingestionSources.syncStatus.useQuery(undefined, { refetchInterval: 5000, staleTime: 0 });
  const latestSyncByUsername = new Map((syncStatuses.data ?? []).map(item => [item.username, item]));
  const runObservabilityNow = trpc.ingestionSources.runObservabilityNow.useMutation({
    onSuccess: async result => {
      await Promise.all([utils.ingestionSources.list.invalidate(), utils.ingestionSources.summary.invalidate(), utils.ingestionSources.consolidatedReport.invalidate(), utils.ingestionSources.snapshots.invalidate(), utils.ingestionSources.executiveReport.invalidate()]);
      sonnerToast.success("Observabilidade executada", { description: `${result.deletedSnapshots} snapshot(s) antigo(s) removido(s); novo snapshot gerado com sucesso.` });
    },
    onError: error => sonnerToast.error("Não foi possível executar a rotina", { description: friendlyAdminErrorMessage(error, "Tente novamente.") }),
  });
  const [pendingSourceId, setPendingSourceId] = useState<number | null>(null);
  const [pendingReactivationKey, setPendingReactivationKey] = useState<string | null>(null);
  const [pendingStorySourceId, setPendingStorySourceId] = useState<number | null>(null);
  const [reactivationTarget, setReactivationTarget] = useState<{ sourceKey: string; name: string } | null>(null);
  const [reprocessNow, setReprocessNow] = useState(true);
  const [isSyncingStories, setIsSyncingStories] = useState(false);
  const [storySyncAlert, setStorySyncAlert] = useState<{ sourceName: string; reason: string } | null>(null);
  const [meta110HelpOpen, setMeta110HelpOpen] = useState(false);
  const [newSourceOpen, setNewSourceOpen] = useState(false);
  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceKind, setNewSourceKind] = useState<"instagram" | "public">("instagram");
  const [newSourceHandle, setNewSourceHandle] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [detailsSource, setDetailsSource] = useState<NonNullable<typeof sources.data>[number] | null>(null);
  const createSource = trpc.ingestionSources.create.useMutation({
    onSuccess: async () => {
      await utils.ingestionSources.list.invalidate();
      setNewSourceOpen(false);
      setNewSourceName("");
      setNewSourceKind("instagram");
      setNewSourceHandle("");
      setNewSourceUrl("");
      sonnerToast.success("Fonte cadastrada", { description: "A nova fonte foi adicionada à lista de monitoramento." });
    },
    onError: error => sonnerToast.error("Não foi possível cadastrar a fonte", { description: friendlyAdminErrorMessage(error, "Verifique os dados e tente novamente.") }),
  });
  const update = trpc.ingestionSources.update.useMutation({
    onSuccess: async () => {
      await utils.ingestionSources.list.invalidate();
      sonnerToast.success("Fonte atualizada", { description: "A configuração foi salva e será usada na próxima execução." });
    },
    onError: error => sonnerToast.error("Não foi possível salvar a fonte", { description: friendlyAdminErrorMessage(error, "Tente novamente.") }),
    onSettled: () => setPendingSourceId(null),
  });
  const reactivate = trpc.ingestionSources.reactivate.useMutation({
    onSuccess: async result => {
      await Promise.all([utils.ingestionSources.list.invalidate(), utils.ingestionSources.operationalTimeline.invalidate()]);
      sonnerToast.success(result.reprocess === "succeeded" ? "Fonte reativada e reprocessada" : "Fonte reativada", { description: result.reprocess === "failed" ? "A fonte foi reativada, mas o reprocessamento imediato falhou." : result.reprocess === "succeeded" ? "A execução focada terminou com sucesso." : "O bloqueio automático foi limpo; a fonte voltará ao próximo ciclo." });
    },
    onError: error => sonnerToast.error("Não foi possível reativar a fonte", { description: friendlyAdminErrorMessage(error, "Tente novamente.") }),
    onSettled: () => setPendingReactivationKey(null),
  });
  const mockSettingsUpdate = trpc.ingestionReports.setMockSettings.useMutation({
    onSuccess: async result => {
      await utils.ingestionReports.mockSettings.invalidate();
      sonnerToast.success(result.allowSandboxMocks ? "Mocks de sandbox ativados" : "Mocks de sandbox desativados", { description: result.allowSandboxMocks ? "Falhas externas no preview poderão usar eventos de teste marcados." : "O preview tentará acessar as fontes reais e não usará fallback simulado." });
    },
    onError: error => sonnerToast.error("Não foi possível atualizar os mocks", { description: friendlyAdminErrorMessage(error, "Tente novamente.") }),
  });
  const syncStories = async (sourceId: number, username: string) => {
    if (isSyncingStories) return;
    setPendingStorySourceId(sourceId);
    setIsSyncingStories(true);
    setStorySyncAlert(null);
    try {
      await postAdminJson("/api/v2/admin/sync-stories", { username: username.replace(/^@+/, "").trim().toLowerCase() });
      await Promise.all([utils.adminRoutine.status.invalidate(), utils.ingestionReports.logs.invalidate()]);
      await utils.ingestionSources.syncStatus.invalidate();
      sonnerToast.success("Stories sincronizados", { description: "A sincronização foi concluída e o processamento de Vision/OCR foi registrado.", icon: <CheckCircle2 size={16} aria-hidden="true" />, duration: 5000 });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/code\s*110|invalid user id|oauthexception/i.test(reason)) setStorySyncAlert({ sourceName: username.replace(/^@+/, "").toLowerCase(), reason: reason.replace(/https?:\/\/\S+|Bearer\s+\S+|access_token[= ][^\s&]+/gi, "[redacted]").slice(0, 500) });
      sonnerToast.error("Não foi possível sincronizar Stories", { description: friendlyAdminErrorMessage(error, "Tente novamente.") });
    } finally {
      setPendingStorySourceId(null);
      setIsSyncingStories(false);
    }
  };
  const saveSource = (sourceId: number, input: { isEnabled: boolean; priority: number; frequencyMinutes: number; p95LatencyThresholdMs: number; handle?: string | null }) => {
    if (update.isPending) return;
    setPendingSourceId(sourceId);
    update.mutate({ id: sourceId, ...input });
  };
  const reactivateSource = (sourceKey: string) => {
    if (reactivate.isPending) return;
    const source = sources.data?.find(item => item.sourceKey === sourceKey);
    setReactivationTarget({ sourceKey, name: source?.name ?? sourceKey });
    setReprocessNow(true);
  };
  const confirmReactivation = () => {
    if (!reactivationTarget || reactivate.isPending) return;
    setPendingReactivationKey(reactivationTarget.sourceKey);
    reactivate.mutate({ sourceKey: reactivationTarget.sourceKey, reprocessNow });
    setReactivationTarget(null);
  };
  const copyMetaSupportSummary = async () => {
    if (!storySyncAlert) return;
    const summary = [
      "WeekendVibes — checklist de suporte Meta",
      `Perfil monitorado: ${storySyncAlert.sourceName}`,
      "Falha: OAuthException 110 / Invalid user id",
      `Motivo retornado (sanitizado): ${storySyncAlert.reason}`,
      "Ação: confirmar username público, conta profissional e vínculo Meta Business; executar Business Discovery; manter pausado até HTTP 200.",
      "Segurança: este resumo não contém tokens, chaves, cookies, DATABASE_URL, IDs privados ou payloads confidenciais.",
    ].join("\n");
    try {
      await navigator.clipboard.writeText(summary);
      sonnerToast.success("Resumo copiado", { description: "O checklist anonimizado está pronto para o suporte." });
    } catch {
      sonnerToast.error("Não foi possível copiar", { description: "Verifique a permissão de área de transferência do navegador." });
    }
  };
  const copyActorRunId = async (actorRunId: string) => {
    try {
      await navigator.clipboard.writeText(actorRunId);
      sonnerToast.success("actorRunId copiado com sucesso", { description: "O identificador da execução está disponível na área de transferência." });
    } catch {
      sonnerToast.error("Não foi possível copiar", { description: "Selecione o actorRunId manualmente para copiá-lo." });
    }
  };
  const downloadTelemetrySeries = (format: "csv" | "json") => {
    const series = executiveReport.data?.series ?? [];
    const category = failureFilter === "all" ? "geral" : failureFilter;
    const today = new Date().toISOString().slice(0, 10);
    const filename = `auditoria_${category}_${graphPeriod}dias_${today}.${format}`;
    const content = format === "json"
      ? JSON.stringify({ periodDays: graphPeriod, series }, null, 2)
      : `\uFEFFdate,waf,meta110,network,succeeded,total,successRate\n${series.map((point: { date: string; waf: number; meta110: number; network: number; succeeded: number; total: number; successRate: number }) => [point.date, point.waf, point.meta110, point.network, point.succeeded, point.total, point.successRate].join(",")).join("\n")}`;
    const blob = new Blob([content], { type: format === "json" ? "application/json;charset=utf-8" : "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };
  const downloadConsolidatedCatalog = async (format: "json" | "csv" = "json") => {
    try {
      let content: string;
      let filename: string;
      if (format === "csv") {
        const result = await consolidatedCsvExport.refetch();
        content = result.data?.csv ?? "\uFEFF";
        filename = result.data?.filename ?? `catalogo_consolidado_${new Date().toISOString().slice(0, 10)}.csv`;
      } else {
        const result = await consolidatedReport.refetch();
        const fallback = { generatedAt: new Date().toISOString(), totalSources: 0, activeSources: 0, pausedSources: 0, sources: [] };
        content = JSON.stringify(result.data ?? fallback, null, 2);
        filename = `catalogo_consolidado_${new Date().toISOString().slice(0, 10)}.json`;
      }
      const url = URL.createObjectURL(new Blob([content], { type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      sonnerToast.error("Não foi possível exportar o catálogo consolidado", { description: friendlyAdminErrorMessage(error, "Tente novamente.") });
    }
  };
  const submitNewSource = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createSource.isPending) return;
    const name = newSourceName.trim();
    const handle = newSourceHandle.trim().replace(/^@+/, "");
    const url = newSourceUrl.trim();
    if (name.length < 2 || (!handle && !url)) {
      sonnerToast.error("Revise os dados da fonte", { description: "Informe o nome e um handle ou URL válida." });
      return;
    }
    createSource.mutate({ name, kind: newSourceKind, handle: handle || undefined, url: url || undefined });
  };

  return (
    <section className="mt-6 rounded-3xl border border-white/10 bg-white/[0.04] p-5 sm:p-7" aria-labelledby="sources-heading">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-orange-200"><SlidersHorizontal size={18} /><p className="text-xs font-black uppercase tracking-[0.2em]">Governança da ingestão</p></div>
          <h2 id="sources-heading" className="mt-2 text-xl font-black">Fontes monitoradas</h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-zinc-400">Ative ou pause perfis, ajuste a prioridade e defina a cadência desejada. A rotina existente continua sendo a responsável pelo disparo, evitando schedules duplicados.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-2" aria-label="Exportar Catálogo Consolidado"><button type="button" onClick={() => void downloadConsolidatedCatalog("json")} disabled={consolidatedReport.isFetching || consolidatedCsvExport.isFetching} aria-busy={consolidatedReport.isFetching} aria-label="Exportar Catálogo Consolidado em JSON" className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-orange-300/30 bg-orange-300/10 px-3 text-xs font-black text-orange-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 disabled:opacity-50"><Download size={14} aria-hidden="true" /> {consolidatedReport.isFetching ? "Gerando JSON..." : "Catálogo JSON"}</button><button type="button" onClick={() => void downloadConsolidatedCatalog("csv")} disabled={consolidatedReport.isFetching || consolidatedCsvExport.isFetching} aria-busy={consolidatedCsvExport.isFetching} aria-label="Exportar Catálogo Consolidado em CSV" className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-emerald-300/30 bg-emerald-300/10 px-3 text-xs font-black text-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-50"><Download size={14} aria-hidden="true" /> {consolidatedCsvExport.isFetching ? "Gerando CSV..." : "Catálogo CSV"}</button></div>
          <button type="button" onClick={() => runObservabilityNow.mutate()} disabled={runObservabilityNow.isPending} aria-busy={runObservabilityNow.isPending} aria-label="Forçar execução do cron de observabilidade" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-sky-300/30 bg-sky-300/10 px-3 py-2 text-xs font-black text-sky-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 disabled:cursor-wait disabled:opacity-50"><RefreshCw size={14} className={runObservabilityNow.isPending ? "animate-spin" : ""} aria-hidden="true" /> {runObservabilityNow.isPending ? "Executando cron..." : "Forçar execução do cron"}</button>
          <label className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs font-black text-zinc-300"><input type="checkbox" checked={openOnly} onChange={event => setOpenOnly(event.target.checked)} className="size-4 accent-rose-300" /> Apenas OPEN</label>
          <label className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs font-black text-zinc-300">Falha<select aria-label="Filtrar por motivo da falha" value={failureFilter} onChange={event => setFailureFilter(event.target.value as FailureFilter)} className="min-h-9 rounded-lg border border-white/10 bg-zinc-900 px-2 text-xs text-white"><option value="all">Todas</option><option value="waf">WAF / Cloudflare</option><option value="meta110">Meta API (Code 110)</option><option value="network">Timeout / Rede</option></select></label>
          <label className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs font-black text-zinc-300">Período<select aria-label="Filtrar por período" value={periodFilter} onChange={event => setPeriodFilter(event.target.value as typeof periodFilter)} className="min-h-9 rounded-lg border border-white/10 bg-zinc-900 px-2 text-xs text-white"><option value="all">Todos</option><option value="7d">Últimos 7 dias</option><option value="30d">Últimos 30 dias</option></select></label>
          <button type="button" onClick={() => void sources.refetch()} disabled={sources.isFetching} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs font-black text-zinc-300 hover:border-orange-300/50 hover:text-orange-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 disabled:cursor-wait disabled:opacity-50" aria-label="Atualizar fontes" aria-busy={sources.isFetching}><RefreshCw size={14} className={sources.isFetching ? "animate-spin" : ""} /> {sources.isFetching ? "Atualizando..." : "Atualizar"}</button>
          <button type="button" onClick={() => setNewSourceOpen(true)} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-orange-300 px-3 py-2 text-xs font-black text-zinc-950 hover:bg-orange-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300">Nova Fonte</button>
        </div>
      </div>
      {newSourceOpen && <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4" role="dialog" aria-modal="true" aria-labelledby="new-source-title">
        <form onSubmit={submitNewSource} className="w-full max-w-lg rounded-2xl border border-white/10 bg-zinc-900 p-5 shadow-2xl sm:p-6">
          <div className="flex items-start justify-between gap-4"><div><h3 id="new-source-title" className="text-lg font-black text-white">Nova Fonte</h3><p className="mt-1 text-sm text-zinc-400">Cadastre um local para monitoramento automático.</p></div><button type="button" onClick={() => setNewSourceOpen(false)} className="rounded-lg px-2 py-1 text-zinc-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300" aria-label="Fechar cadastro de fonte">×</button></div>
          <div className="mt-5 grid gap-4">
            <label className="grid gap-1 text-xs font-black uppercase tracking-wider text-zinc-400">Nome do local<input value={newSourceName} onChange={event => setNewSourceName(event.target.value)} autoFocus required minLength={2} maxLength={180} placeholder="Ex.: Bar da Praia" className="min-h-11 rounded-xl border border-white/10 bg-zinc-950 px-3 text-sm font-bold normal-case tracking-normal text-white outline-none focus:border-orange-300/60" /></label>
            <label className="grid gap-1 text-xs font-black uppercase tracking-wider text-zinc-400">Plataforma/Tipo<select value={newSourceKind} onChange={event => setNewSourceKind(event.target.value as "instagram" | "public")} className="min-h-11 rounded-xl border border-white/10 bg-zinc-950 px-3 text-sm font-bold normal-case tracking-normal text-white outline-none focus:border-orange-300/60"><option value="instagram">Instagram</option><option value="public">Fonte pública</option></select></label>
            <label className="grid gap-1 text-xs font-black uppercase tracking-wider text-zinc-400">Handle<input value={newSourceHandle} onChange={event => setNewSourceHandle(event.target.value)} maxLength={180} placeholder="@nomedobar (opcional se usar URL)" className="min-h-11 rounded-xl border border-white/10 bg-zinc-950 px-3 text-sm font-bold normal-case tracking-normal text-white outline-none focus:border-orange-300/60" /></label>
            <label className="grid gap-1 text-xs font-black uppercase tracking-wider text-zinc-400">URL<input value={newSourceUrl} onChange={event => setNewSourceUrl(event.target.value)} type="url" placeholder="https://... (opcional se usar handle)" className="min-h-11 rounded-xl border border-white/10 bg-zinc-950 px-3 text-sm font-bold normal-case tracking-normal text-white outline-none focus:border-orange-300/60" /></label>
          </div>
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"><button type="button" onClick={() => setNewSourceOpen(false)} disabled={createSource.isPending} className="min-h-11 rounded-xl border border-white/10 px-4 text-xs font-black text-zinc-300 hover:border-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 disabled:opacity-50">Cancelar</button><button type="submit" disabled={createSource.isPending} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-orange-300 px-4 text-xs font-black text-zinc-950 hover:bg-orange-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 disabled:cursor-wait disabled:opacity-50">{createSource.isPending && <Loader2 size={14} className="animate-spin" />} {createSource.isPending ? "Salvando..." : "Salvar fonte"}</button></div>
        </form>
      </div>}
      {reactivationTarget && <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4" role="dialog" aria-modal="true" aria-labelledby="reactivation-title"><div className="w-full max-w-lg rounded-2xl border border-white/10 bg-zinc-900 p-5 text-white shadow-2xl sm:p-6"><h3 id="reactivation-title" className="text-lg font-black">Reativar fonte?</h3><p className="mt-2 text-sm text-zinc-300">Tem certeza que deseja reativar <strong>{reactivationTarget.name}</strong>? O Circuit Breaker será resetado.</p><label className="mt-5 flex items-start gap-3 rounded-xl border border-white/10 p-3 text-sm text-zinc-200"><input type="checkbox" checked={reprocessNow} onChange={event => setReprocessNow(event.target.checked)} className="mt-1 size-4 accent-orange-300" /> <span><strong>Reprocessar agora</strong><span className="mt-1 block text-xs text-zinc-400">Executa uma rodada focada imediatamente, sem aguardar o próximo cron.</span></span></label><div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"><button type="button" onClick={() => setReactivationTarget(null)} disabled={reactivate.isPending} className="min-h-11 rounded-xl border border-white/10 px-4 text-xs font-black text-zinc-300 disabled:opacity-50">Cancelar</button><button type="button" onClick={confirmReactivation} disabled={reactivate.isPending} className="min-h-11 rounded-xl bg-orange-300 px-4 text-xs font-black text-zinc-950 disabled:opacity-50">{reactivate.isPending ? "Reativando..." : "Confirmar reativação"}</button></div></div></div>}
      {sources.isLoading && <p className="mt-5 rounded-2xl border border-white/10 p-5 text-sm text-zinc-400">Carregando fontes...</p>}
      {sources.isError && <p role="alert" className="mt-5 rounded-2xl border border-rose-300/20 bg-rose-400/10 p-5 text-sm text-rose-100">Falha técnica ao carregar as fontes: {friendlyAdminErrorMessage(sources.error, "verifique a sessão e tente novamente.")}</p>}{(sourceSummary.isError || executiveReport.isError || syncStatuses.isError) && <p role="alert" className="mt-3 rounded-2xl border border-amber-300/20 bg-amber-400/10 p-5 text-sm text-amber-100">Parte do diagnóstico de fontes está indisponível: {friendlyAdminErrorMessage(sourceSummary.error || executiveReport.error || syncStatuses.error, "tente novamente em instantes.")}</p>}
      <div className="mt-5 rounded-2xl border border-violet-300/20 bg-violet-300/5 p-4" data-testid="sandbox-mock-settings"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><p className="text-sm font-black text-violet-100">Permitir Mocks no Sandbox</p><p className="mt-1 text-xs leading-relaxed text-zinc-400">Quando ativo, falhas de rede no preview podem usar eventos simulados marcados. Em produção, esta opção permanece sempre desativada.</p></div><button type="button" role="switch" aria-checked={mockSettings.data?.allowSandboxMocks === true} aria-busy={mockSettingsUpdate.isPending} disabled={mockSettings.isLoading || mockSettingsUpdate.isPending || mockSettings.data?.environment === "production"} onClick={() => mockSettingsUpdate.mutate({ allowSandboxMocks: !(mockSettings.data?.allowSandboxMocks === true) })} className={`inline-flex min-h-11 items-center justify-center rounded-xl border px-4 py-2 text-xs font-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-200 disabled:cursor-wait disabled:opacity-50 ${mockSettings.data?.allowSandboxMocks ? "border-violet-200/50 bg-violet-300 text-zinc-950" : "border-white/10 text-zinc-300"}`}>{mockSettingsUpdate.isPending ? <><Loader2 size={14} className="mr-2 animate-spin" /> Salvando...</> : mockSettings.data?.allowSandboxMocks ? "Ativado" : "Desativado"}</button></div></div>
      <SourceKpiGrid summary={sourceSummary.data} trends={executiveReport.data?.trends} />
      <TelemetryChart period={graphPeriod} onPeriodChange={setGraphPeriod} series={executiveReport.data?.series ?? []} successTrend={executiveReport.data?.trends.successRate} onExport={downloadTelemetrySeries} />
      {storySyncAlert && <div className="mt-5 flex flex-col gap-3 rounded-2xl border border-amber-300/40 bg-amber-400/10 p-4 text-amber-50 sm:flex-row sm:items-start sm:justify-between" role="alert" aria-live="assertive" data-testid="meta-oauth-110-alert"><div className="flex items-start gap-3"><AlertTriangle size={19} className="mt-0.5 shrink-0 text-amber-300" aria-hidden="true" /><div><p className="text-sm font-black">Meta recusou a sincronização (OAuthException 110)</p><p className="mt-1 text-xs leading-relaxed text-amber-100/80">O perfil <strong>{storySyncAlert.sourceName}</strong> não foi encontrado ou o ID Meta está inválido. A fonte foi mantida protegida; valide o Business Discovery antes de tentar reativá-la novamente.</p></div></div><button type="button" onClick={() => setMeta110HelpOpen(true)} className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-amber-200/40 px-3 py-2 text-xs font-black text-amber-50 hover:bg-amber-200/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200" aria-label="Como resolver OAuthException 110"><CircleHelp size={15} aria-hidden="true" /> Como resolver</button></div>}
      <div className="mt-5 rounded-2xl border border-white/10 bg-black/10 p-4" data-testid="health-transition-widget" aria-label="Últimas transições de saúde">
        <div className="flex flex-wrap items-center justify-between gap-2"><div><p className="text-sm font-black text-white">Últimas transições de saúde</p><p className="mt-1 text-xs text-zinc-500">Registro das mudanças detectadas pelo monitor executivo.</p></div><span className="rounded-full border border-white/10 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-zinc-300">Saúde atual: {executiveReport.data?.system_health_status ?? "—"}</span></div>
        {executiveReport.data?.healthTransitions?.length ? <ol className="mt-3 grid gap-2 sm:grid-cols-2">{executiveReport.data.healthTransitions.map((transition: { id: number | string; previousStatus: string | null; nextStatus: string; observedAt: string | Date; reason: string }) => <li key={transition.id} className="rounded-xl border border-white/10 p-3 text-xs text-zinc-300"><div className="flex items-center justify-between gap-2"><strong>{transition.previousStatus ?? "inicial"} → {transition.nextStatus}</strong><time className="text-zinc-500" dateTime={String(transition.observedAt)}>{formatTimestamp(transition.observedAt)}</time></div><p className="mt-1 text-zinc-500">{transition.reason}</p></li>)}</ol> : <p className="mt-3 text-xs text-zinc-500">Nenhuma transição registrada ainda.</p>}
      </div>
      <div className="mt-5 space-y-3">
        {sources.data?.map(source => {
          const rowPending = update.isPending && pendingSourceId === source.id;
          const defaultP95 = source.kind === "instagram" ? 20_000 : 3_000;
          const latestSync = source.kind === "instagram" && source.handle ? latestSyncByUsername.get(source.handle.replace(/^@+/, "").toLowerCase()) : undefined;
          const ape22Sync = source.sourceKey === "instagram:ape22afesta" ? ape22SyncPresentation({ queryLoading: syncStatuses.isLoading, queryError: syncStatuses.isError, latestStatus: latestSync?.status, sourceStatus: source.lastStatus }) : null;
          return <article key={source.id} className="rounded-2xl border border-white/10 bg-zinc-950/35 p-4" aria-busy={rowPending}>
            {source.circuitState === "open" && <div className="mb-4 flex flex-col gap-2 rounded-xl border border-rose-300/30 bg-rose-400/10 p-3 text-rose-100 sm:flex-row sm:items-center sm:justify-between" role="alert" data-testid={`circuit-open-${source.id}`}><div className="flex items-start gap-2"><AlertTriangle size={17} className="mt-0.5 shrink-0 text-rose-300" aria-hidden="true" /><div><p className="text-xs font-black uppercase tracking-wider">Circuit Breaker OPEN — ingestão pausada</p><p className="mt-1 text-xs text-rose-100/80">{source.circuitFailureCount} falha(s) consecutiva(s). A fonte está protegida até a reativação manual ou a próxima janela permitida.</p></div></div><span className="w-fit rounded-full bg-rose-300/20 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-rose-200">Pausada preventivamente</span></div>}
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><h3 className="font-black text-white">{source.name}</h3><span className="rounded-full border border-white/10 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-zinc-400">{source.kind === "instagram" ? "Instagram" : "Fonte pública"}</span><span className={`rounded-full px-2 py-1 text-[10px] font-black uppercase tracking-wider ${source.isEnabled ? "bg-emerald-400/15 text-emerald-200" : "bg-zinc-700/50 text-zinc-400"}`}>{source.isEnabled ? "Ativa" : "Pausada"}</span>{ape22Sync && <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[10px] font-black uppercase tracking-wider ${ape22Sync.className}`} data-testid="ape22-sync-status" aria-label={`Status de sincronização do APÊ 22: ${ape22Sync.label}`}>{ape22Sync.icon === "loading" ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : ape22Sync.icon === "success" ? <CheckCircle2 size={11} aria-hidden="true" /> : ape22Sync.icon === "error" ? <AlertTriangle size={11} aria-hidden="true" /> : ape22Sync.icon === "partial" ? <Clock3 size={11} aria-hidden="true" /> : <Clock3 size={11} aria-hidden="true" />}{ape22Sync.label}</span>}</div>
                {source.kind === "instagram" ? <><label className="mt-1 block text-[10px] font-black uppercase tracking-wider text-zinc-500">Username/ID Meta<input aria-label={`Username/ID Meta de ${source.name}`} defaultValue={source.handle ?? ""} disabled={update.isPending} onBlur={event => saveSource(source.id, { isEnabled: source.isEnabled === 1, priority: source.priority, frequencyMinutes: source.frequencyMinutes, p95LatencyThresholdMs: source.p95LatencyThresholdMs ?? defaultP95, handle: event.currentTarget.value })} className="mt-1 min-h-9 w-full max-w-xs rounded-lg border border-white/10 bg-zinc-900 px-2 text-xs font-bold normal-case tracking-normal text-white outline-none focus:border-orange-300/60 disabled:opacity-50" /></label></> : <p className="mt-1 truncate text-xs text-zinc-500">{source.url}</p>}
                <div className="mt-2 grid gap-1 text-xs text-zinc-400 sm:grid-cols-2 sm:gap-x-4"><p className="flex items-center gap-2"><Clock3 size={13} className="text-orange-300" /> Última tentativa: {formatTimestamp(source.lastAttemptAt)}</p><p className="flex items-center gap-2"><CheckCircle2 size={13} className="text-emerald-300" /> Último sucesso: {formatLastSuccess(source.lastSuccessAt)}</p></div><p className="mt-1 text-xs"><span className={source.lastStatus === "failed" ? "text-rose-200" : "text-zinc-400"}>Estado da última execução: {source.lastStatus}</span></p>{source.kind === "instagram" && <div className="mt-2 rounded-lg border border-sky-300/20 bg-sky-400/5 p-2 text-xs text-sky-100" data-testid={`actor-sync-status-${source.id}`}><div className="grid gap-2 sm:grid-cols-2"><span className="min-w-0"><strong>Última sincronização Apify:</strong> <span className="group relative inline-flex max-w-full cursor-help rounded px-1 outline-none focus-visible:ring-2 focus-visible:ring-sky-300" tabIndex={0} title={syncTooltipLabel({ startedAt: latestSync?.startedAt, finishedAt: latestSync?.finishedAt, lastAttemptAt: source.lastAttemptAt, lastSuccessAt: source.lastSuccessAt })} aria-label={syncTooltipLabel({ startedAt: latestSync?.startedAt, finishedAt: latestSync?.finishedAt, lastAttemptAt: source.lastAttemptAt, lastSuccessAt: source.lastSuccessAt })}>{latestSync ? syncStatusLabel(latestSync.status) : "Ainda não registrada"}<span role="tooltip" className="pointer-events-none absolute bottom-full left-0 z-30 mb-2 hidden w-max max-w-[min(18rem,calc(100vw-3rem))] whitespace-normal rounded-lg border border-sky-200/30 bg-zinc-950 px-2 py-1 text-[11px] font-normal normal-case tracking-normal text-sky-50 shadow-xl group-hover:block group-focus:block">{syncTooltipLabel({ startedAt: latestSync?.startedAt, finishedAt: latestSync?.finishedAt, lastAttemptAt: source.lastAttemptAt, lastSuccessAt: source.lastSuccessAt })}</span></span></span><span className="flex min-w-0 items-start gap-1"><strong>actorRunId:</strong> <code className="min-w-0 break-all text-sky-200">{latestSync?.actorRunId ?? "—"}</code>{latestSync?.actorRunId && <button type="button" onClick={() => void copyActorRunId(latestSync.actorRunId!)} className="inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-md border border-sky-200/20 text-sky-100 hover:border-sky-100/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300" aria-label={`Copiar actorRunId ${latestSync.actorRunId}`}><Copy size={12} aria-hidden="true" /></button>}</span></div>{latestSync && <p className="mt-1 text-[11px] text-sky-100/70">Provedor: {latestSync.providerStatus ?? "—"} · Iniciada em {formatTimestamp(latestSync.startedAt)} · Finalizada em {formatTimestamp(latestSync.finishedAt)}</p>}</div>}{source.lastStatus === "failed" && (source.lastMessage || source.lastFailureReason) && <p className="mt-2 rounded-lg border border-rose-300/20 bg-rose-400/10 p-2 text-xs text-rose-100" data-testid={`failure-reason-${source.id}`}><strong>Motivo da última falha:</strong> {source.lastMessage || source.lastFailureReason}</p>}{source.lastExecutionFeedback && <p className="mt-2 rounded-lg border border-emerald-300/20 bg-emerald-400/10 p-2 text-xs text-emerald-100" data-testid={`execution-feedback-${source.id}`}><strong>Última execução focada:</strong> {source.lastExecutionFeedback}</p>}
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-5 lg:min-w-[620px]">
                <button type="button" onClick={() => setDetailsSource(source)} className="inline-flex min-h-10 items-center justify-center rounded-xl border border-white/10 px-3 text-xs font-black text-zinc-200 hover:border-orange-300/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300" aria-label={`Ver detalhes de ${source.name}`}>Detalhes</button>
                <label className="text-[11px] font-black uppercase tracking-wider text-zinc-500">Prioridade<input aria-label={`Prioridade de ${source.name}`} type="number" min={1} max={1000} defaultValue={source.priority} disabled={update.isPending} onBlur={event => saveSource(source.id, { isEnabled: source.isEnabled === 1, priority: Number(event.currentTarget.value), frequencyMinutes: source.frequencyMinutes, p95LatencyThresholdMs: source.p95LatencyThresholdMs ?? defaultP95 })} className="mt-1 min-h-10 w-full rounded-xl border border-white/10 bg-zinc-900 px-3 text-sm font-bold text-white outline-none focus:border-orange-300/60 disabled:cursor-wait disabled:opacity-50" /></label>
                <label className="text-[11px] font-black uppercase tracking-wider text-zinc-500">P95 máximo (ms)<input aria-label={`Limite P95 de ${source.name}`} type="number" min={500} max={60000} step={100} defaultValue={source.p95LatencyThresholdMs ?? defaultP95} disabled={update.isPending} onBlur={event => saveSource(source.id, { isEnabled: source.isEnabled === 1, priority: source.priority, frequencyMinutes: source.frequencyMinutes, p95LatencyThresholdMs: Number(event.currentTarget.value) || defaultP95 })} className="mt-1 min-h-10 w-full rounded-xl border border-white/10 bg-zinc-900 px-3 text-sm font-bold text-white outline-none focus:border-orange-300/60 disabled:cursor-wait disabled:opacity-50" /></label><label className="text-[11px] font-black uppercase tracking-wider text-zinc-500">Frequência<select aria-label={`Frequência de ${source.name}`} defaultValue={source.frequencyMinutes} disabled={update.isPending} onChange={event => saveSource(source.id, { isEnabled: source.isEnabled === 1, priority: source.priority, frequencyMinutes: Number(event.target.value), p95LatencyThresholdMs: source.p95LatencyThresholdMs ?? defaultP95 })} className="mt-1 min-h-10 w-full rounded-xl border border-white/10 bg-zinc-900 px-3 text-sm font-bold text-white outline-none focus:border-orange-300/60 disabled:cursor-wait disabled:opacity-50">{frequencyOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
                <button type="button" onClick={() => saveSource(source.id, { isEnabled: source.isEnabled !== 1, priority: source.priority, frequencyMinutes: source.frequencyMinutes, p95LatencyThresholdMs: source.p95LatencyThresholdMs ?? defaultP95 })} disabled={update.isPending || isSyncingStories} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-white/10 px-3 text-xs font-black text-zinc-200 hover:border-orange-300/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 disabled:cursor-wait disabled:opacity-50" aria-pressed={source.isEnabled === 1} aria-busy={rowPending}><Power size={14} /> {rowPending ? <><Loader2 size={14} className="animate-spin" /> Salvando...</> : source.isEnabled ? "Pausar Ingestão" : "Retomar Ingestão"}</button>{source.circuitState === "open" && <button type="button" onClick={() => reactivateSource(source.sourceKey)} disabled={reactivate.isPending} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-amber-300/30 px-3 text-xs font-black text-amber-100 hover:border-amber-200/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 disabled:cursor-wait disabled:opacity-50" aria-label={`Reativar Fonte ${source.name}`}>{pendingReactivationKey === source.sourceKey ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} {pendingReactivationKey === source.sourceKey ? "Reativando..." : "Reativar Fonte"}</button>}{source.kind === "instagram" && <button type="button" onClick={() => { if (isSyncingStories) return; void syncStories(source.id, source.handle ?? ""); }} disabled={isSyncingStories || !source.isEnabled} aria-busy={isSyncingStories && pendingStorySourceId === source.id} aria-label={`Sincronizar Stories de ${source.name}`} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-fuchsia-300/25 px-3 text-xs font-black text-fuchsia-100 hover:border-fuchsia-200/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-300 disabled:cursor-wait disabled:opacity-50">{isSyncingStories && pendingStorySourceId === source.id ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}{isSyncingStories && pendingStorySourceId === source.id ? "Sincronizando..." : "Sincronizar Stories"}</button>}
              </div>
            </div>
            {rowPending && <p className="mt-3 flex items-center gap-2 text-xs text-orange-200" role="status"><Save size={13} /> Salvando configuração...</p>}
            {source.lastStatus === "succeeded" && !rowPending && <p className="mt-3 flex items-center gap-2 text-xs text-emerald-200"><CheckCircle2 size={13} /> A fonte respondeu com sucesso na última execução.</p>}
          </article>;
        })}
      </div>
      {meta110HelpOpen && <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4" role="dialog" aria-modal="true" aria-labelledby="meta-110-help-title"><div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-amber-300/30 bg-zinc-900 p-5 text-white shadow-2xl sm:p-7"><div className="flex items-start justify-between gap-4"><div><p className="text-[10px] font-black uppercase tracking-[0.2em] text-amber-300">Guia de diagnóstico</p><h3 id="meta-110-help-title" className="mt-1 text-xl font-black">Como resolver o OAuthException 110</h3><p className="mt-2 text-sm leading-relaxed text-zinc-300">Esse retorno significa que a Meta não conseguiu localizar o perfil informado no Business Discovery. A fonte permanece protegida para evitar chamadas inválidas e eventos incorretos.</p></div><button type="button" onClick={() => setMeta110HelpOpen(false)} className="rounded-lg p-2 text-zinc-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200" aria-label="Fechar instruções OAuthException 110"><X size={18} aria-hidden="true" /></button></div><div className="mt-4 rounded-xl border border-rose-300/20 bg-rose-400/10 p-3 text-xs text-rose-100"><strong>Motivo retornado pela Meta:</strong><code className="mt-1 block break-words text-rose-50">{storySyncAlert?.reason ?? "Não disponível"}</code></div><div className="mt-4 flex flex-col gap-2 sm:flex-row"><a href="https://developers.facebook.com/tools/explorer/" target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center justify-center rounded-xl bg-amber-300 px-4 py-2 text-xs font-black text-zinc-950 hover:bg-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-100" data-testid="meta-business-discovery-link">Abrir Graph API Explorer</a><button type="button" onClick={copyMetaSupportSummary} className="inline-flex min-h-11 items-center justify-center rounded-xl border border-amber-200/40 px-4 py-2 text-xs font-black text-amber-50 hover:bg-amber-200/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200" data-testid="copy-meta-support-summary">Copiar Resumo para Suporte</button></div><ol className="mt-5 space-y-3 text-sm text-zinc-200"><li className="rounded-xl border border-white/10 bg-white/[0.03] p-3"><strong className="text-amber-200">1. Confirme o username público.</strong><p className="mt-1 text-xs leading-relaxed text-zinc-400">Abra o perfil no Instagram e copie o username atual, sem <code>@</code>, espaços ou URL. Confira também se a conta não foi renomeada, removida ou tornou-se privada.</p></li><li className="rounded-xl border border-white/10 bg-white/[0.03] p-3"><strong className="text-amber-200">2. Verifique a vinculação profissional.</strong><p className="mt-1 text-xs leading-relaxed text-zinc-400">O perfil precisa ser profissional e estar vinculado a uma Página do Facebook/conta Business acessível pelo token Meta configurado no ambiente de produção.</p></li><li className="rounded-xl border border-white/10 bg-white/[0.03] p-3"><strong className="text-amber-200">3. Execute o Business Discovery.</strong><p className="mt-1 text-xs leading-relaxed text-zinc-400">No Graph API Explorer, use a consulta Business Discovery autorizada pelo administrador responsável. Só um retorno HTTP 200 com username correspondente libera a reativação.</p></li><li className="rounded-xl border border-white/10 bg-white/[0.03] p-3"><strong className="text-amber-200">4. Reative e monitore.</strong><p className="mt-1 text-xs leading-relaxed text-zinc-400">Quando a validação passar, clique em “Retomar Ingestão”. Acompanhe o actorRunId e o status da última sincronização na própria linha da fonte.</p></li></ol><div className="mt-5 rounded-xl border border-rose-300/20 bg-rose-400/10 p-3 text-xs leading-relaxed text-rose-100"><strong>Segurança:</strong> nunca cole tokens da Meta ou da Apify neste painel, em tickets ou no navegador. O resumo copiado é anonimizado e não contém tokens, chaves VAPID, cookies ou DATABASE_URL.</div><div className="mt-6 flex justify-end"><button type="button" onClick={() => setMeta110HelpOpen(false)} className="min-h-11 rounded-xl bg-amber-300 px-4 text-xs font-black text-zinc-950 hover:bg-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-100">Entendi</button></div></div></div>}
      {detailsSource && <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4" role="dialog" aria-modal="true" aria-labelledby="source-details-title"><div data-testid="source-details-dialog" className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-white/10 bg-zinc-900 p-5 text-white shadow-2xl sm:p-6"><div className="flex items-start justify-between gap-4"><div><h3 id="source-details-title" className="text-lg font-black">Detalhes da fonte</h3><p className="mt-1 text-sm text-zinc-400">{detailsSource.name}</p></div><button type="button" onClick={() => setDetailsSource(null)} aria-label="Fechar detalhes da fonte" className="rounded-lg px-2 py-1 text-zinc-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300">×</button></div><div className="mt-5 rounded-xl border border-rose-300/20 bg-rose-400/10 p-3 text-sm text-rose-100"><strong>Última falha:</strong> {detailsSource.lastMessage || detailsSource.lastFailureReason || "Nenhuma falha registrada."}</div>{nextAttemptFor(detailsSource) && <p className="mt-3 rounded-xl border border-amber-300/20 bg-amber-400/10 p-3 text-sm text-amber-100"><strong>Próxima tentativa automática prevista:</strong> {formatTimestamp(nextAttemptFor(detailsSource))}<span className="mt-1 block text-xs text-amber-100/70">Calculada pelo cooldown do Circuit Breaker; se não houver backoff persistido, usa a cadência configurada de {detailsSource.frequencyMinutes} minutos.</span></p>}<OperationalTimelineDialog sourceKey={detailsSource.sourceKey} sourceStatus={detailsSource.circuitState} /></div></div>}
    </section>
  );
}

export { frequencyOptions };
