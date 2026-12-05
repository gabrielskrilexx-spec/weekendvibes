import { BarChart3, MousePointerClick, RefreshCw, Users } from "lucide-react";
import type { ReactNode } from "react";
import { trpc } from "@/lib/trpc";

export default function AdminInstagramAttributionPanel() {
  const summary = trpc.analytics.instagramAttribution.useQuery(undefined, { refetchInterval: 60_000 });
  return <section aria-labelledby="instagram-attribution-heading" className="mt-6 rounded-3xl border border-orange-300/20 bg-orange-300/[0.05] p-5 sm:p-7" data-testid="admin-instagram-attribution-panel">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div><p className="text-xs font-black uppercase tracking-[0.2em] text-orange-200">Aquisição</p><h2 id="instagram-attribution-heading" className="mt-1 text-xl font-black">Instagram · visitas e ingressos</h2><p className="mt-1 text-sm text-zinc-400">Sessões anônimas atribuídas por UTM ou referrer, sem cookies ou dados pessoais.</p></div>
      <button type="button" onClick={() => void summary.refetch()} disabled={summary.isFetching} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs font-bold text-zinc-200 hover:bg-white/10 disabled:opacity-60"><RefreshCw size={14} className={summary.isFetching ? "animate-spin" : ""} /> Atualizar</button>
    </div>
    {summary.isLoading && <p role="status" className="mt-5 rounded-2xl border border-white/10 bg-black/10 p-4 text-sm text-zinc-400">Carregando métricas do Instagram…</p>}
    {summary.isError && <p role="alert" className="mt-5 rounded-2xl border border-rose-300/20 bg-rose-400/10 p-4 text-sm text-rose-100">Não foi possível consultar o resumo de Instagram. Tente novamente.</p>}
    {summary.data && <><div className="mt-5 grid gap-3 sm:grid-cols-4"><Metric icon={<Users size={16} />} label="Hoje" value={summary.data.today} /><Metric label="Últimos 7 dias" value={summary.data.last7Days} /><Metric label="Total histórico" value={summary.data.total} /><Metric icon={<MousePointerClick size={16} />} label="Cliques em ingressos" value={`${summary.data.ticketClicks} · ${summary.data.clickRate}%`} /></div><div className="mt-5 flex items-start gap-2 text-sm text-zinc-300"><BarChart3 size={17} className="mt-0.5 text-orange-200" /><div><p className="font-bold">UTM medium</p><p className="mt-1 text-zinc-400">{summary.data.byMedium.length ? summary.data.byMedium.map(item => `${item.medium}: ${item.total}`).join(" · ") : "Ainda não há page views atribuídos."}</p></div></div></>}
  </section>;
}

function Metric({ icon, label, value }: { icon?: ReactNode; label: string; value: ReactNode }) {
  return <div className="rounded-2xl border border-white/10 bg-black/10 p-4">{icon ? <span className="text-orange-200">{icon}</span> : null}<p className="mt-2 text-xs text-zinc-500">{label}</p><p className="text-xl font-black">{value}</p></div>;
}
