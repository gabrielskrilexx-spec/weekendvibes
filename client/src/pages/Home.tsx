import React, { useEffect, useMemo, useState } from "react";
import { CalendarSearch, MapPin, Sparkles, WifiOff, Moon, Sun, Contrast } from "lucide-react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import MobileBottomNav from "@/components/MobileBottomNav";
import EventCard from "@/components/EventCard";
import TodayEvents from "@/components/TodayEvents";
import { EventGridSkeleton } from "@/components/EventSkeletons";
import { useTheme } from "@/contexts/ThemeContext";
import SiteFooter from "@/components/SiteFooter";
import VenueSpotlight from "@/components/VenueSpotlight";
import { addSaoPauloDays, nextDateForWeekday, saoPauloDateKey } from "@/lib/date-format";

const temporalFilters = [
  { label: "Todos", value: "" },
  { label: "Hoje", value: "hoje" },
  { label: "Amanhã", value: "amanha" },
  { label: "Sexta", value: "sexta" },
  { label: "Sábado", value: "sabado" },
  { label: "Domingo", value: "domingo" },
  { label: "Próximos 7 dias", value: "proximos-7-dias" },
] as const;
const cities = ["Todas", "Santos", "Guarujá"];
const categories = ["Todas", "show", "balada", "evento_musical"];
const genres = [{ label: "Todas as vibes", value: "" }, { label: "Funk", value: "funk" }, { label: "House/Eletrônica", value: "house_eletronica" }, { label: "Rap/Trap", value: "rap_trap" }];

type Filters = { day: string; city: string; category: string; genre: string; venue: string };
const defaultFilters: Filters = { day: "", city: "Todas", category: "Todas", genre: "", venue: "" };

function readFiltersFromUrl(): Filters {
  if (typeof window === "undefined") return defaultFilters;
  const params = new URLSearchParams(window.location.search);
  const day = params.get("day") ?? params.get("window") ?? "";
  return {
    day: temporalFilters.some(item => item.value === day) ? day : "",
    city: cities.includes(params.get("city") ?? "") ? params.get("city")! : "Todas",
    category: categories.includes(params.get("category") ?? "") ? params.get("category")! : "Todas",
    genre: genres.some(item => item.value === (params.get("genre") ?? "")) ? params.get("genre") ?? "" : "",
    venue: params.get("venue") ?? "",
  };
}

function filtersToQuery(filters: Filters) {
  const params = new URLSearchParams();
  if (filters.day) params.set("day", filters.day);
  if (filters.city !== "Todas") params.set("city", filters.city);
  if (filters.category !== "Todas") params.set("category", filters.category);
  if (filters.genre) params.set("genre", filters.genre);
  if (filters.venue) params.set("venue", filters.venue);
  return params;
}

function getTemporalRange(day: string, todayKey: string) {
  if (day === "hoje") return { date: todayKey };
  if (day === "amanha") return { date: addSaoPauloDays(todayKey, 1) };
  if (day === "proximos-7-dias") return { startDate: todayKey, endDate: addSaoPauloDays(todayKey, 6) };
  if (day === "sexta") { const date = nextDateForWeekday(todayKey, 5); return { date }; }
  if (day === "sabado") { const date = nextDateForWeekday(todayKey, 6); return { date }; }
  if (day === "domingo") { const date = nextDateForWeekday(todayKey, 0); return { date }; }
  return {};
}

export default function Home() {
  const { theme, toggleTheme, highContrast, toggleContrast } = useTheme();
  const { data: user } = trpc.auth.me.useQuery(undefined, { retry: false, refetchOnWindowFocus: false });
  const [filters, setFilters] = useState<Filters>(readFiltersFromUrl);
  const { data: activeVenues = [] } = trpc.venues.list.useQuery(undefined, { retry: 1, refetchOnWindowFocus: false });
  const todayKey = saoPauloDateKey();
  const temporalRange = useMemo(() => getTemporalRange(filters.day, todayKey), [filters.day, todayKey]);

  useEffect(() => {
    const isAgenda = window.location.pathname === "/agenda";
    const title = isAgenda ? "Agenda de eventos — WeekendVibes" : "Palcos da Baixada — WeekendVibes";
    const description = isAgenda
      ? "Encontre festas, shows e experiências em Santos e Guarujá neste fim de semana."
      : "Explore os espaços e casas de shows de Santos e Guarujá. Descubra seu próximo rolê na Baixada Santista com o WeekendVibes.";
    document.title = title;
    const setMeta = (selector: string, attribute: "name" | "property", key: string, content: string) => {
      let meta = document.head.querySelector(selector) as HTMLMetaElement | null;
      if (!meta) { meta = document.createElement("meta"); meta.setAttribute(attribute, key); document.head.appendChild(meta); }
      meta.setAttribute("content", content);
    };
    setMeta('meta[name="description"]', "name", "description", description);
    setMeta('meta[property="og:title"]', "property", "og:title", title);
    setMeta('meta[property="og:description"]', "property", "og:description", description);
    setMeta('meta[property="og:type"]', "property", "og:type", "website");
    setMeta('meta[name="twitter:title"]', "name", "twitter:title", title);
    setMeta('meta[name="twitter:description"]', "name", "twitter:description", description);
    setMeta('meta[name="twitter:card"]', "name", "twitter:card", "summary_large_image");
    const path = isAgenda ? "/agenda" : window.location.pathname === "/palcos-da-baixada" ? "/palcos-da-baixada" : "/";
    const canonical = document.head.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    const priorPublicUrl = canonical?.href || document.head.querySelector('meta[property="og:url"]')?.getAttribute("content") || "";
    let publicOrigin: string | undefined;
    try { publicOrigin = priorPublicUrl ? new URL(priorPublicUrl).origin : undefined; } catch { publicOrigin = undefined; }
    if (canonical && publicOrigin) canonical.href = `${publicOrigin}${path}`;
    if (publicOrigin) setMeta('meta[property="og:url"]', "property", "og:url", `${publicOrigin}${path}`);
    const imageMeta = document.head.querySelector('meta[property="og:image"]');
    const imageContent = imageMeta?.getAttribute("content") ?? "";
    let imageOrigin: string | undefined;
    try { imageOrigin = imageContent ? new URL(imageContent).origin : undefined; } catch { imageOrigin = undefined; }
    if (imageOrigin) {
      const imageUrl = `${imageOrigin}/og/palcos-da-baixada.png`;
      setMeta('meta[property="og:image"]', "property", "og:image", imageUrl);
      setMeta('meta[name="twitter:image"]', "name", "twitter:image", imageUrl);
    }
  }, []);

  useEffect(() => {
    const query = filtersToQuery(filters).toString();
    const nextUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== nextUrl) window.history.replaceState({}, "", nextUrl);
  }, [filters]);

  useEffect(() => {
    const rawReturn = sessionStorage.getItem("weekendvibes-return-position");
    if (!rawReturn) return;
    try {
      const saved = JSON.parse(rawReturn) as { path?: string; scrollY?: number };
      if (saved.path === `${window.location.pathname}${window.location.search}` && typeof saved.scrollY === "number") {
        requestAnimationFrame(() => window.scrollTo({ top: saved.scrollY, behavior: "auto" }));
      }
    } catch {
      // Ignore malformed navigation state.
    } finally {
      sessionStorage.removeItem("weekendvibes-return-position");
    }
  }, []);

  const eventsQuery = trpc.events.list.useQuery({
    ...temporalRange,
    city: filters.city === "Santos" || filters.city === "Guarujá" ? filters.city : undefined,
    category: filters.category === "show" || filters.category === "balada" || filters.category === "evento_musical" ? filters.category : undefined,
    genre: filters.genre === "funk" || filters.genre === "house_eletronica" || filters.genre === "rap_trap" ? filters.genre : undefined,
    venue: (activeVenues.find(item => item.slug === filters.venue)?.query ?? filters.venue) || undefined,
    size: 40,
  }, { retry: 1, refetchOnWindowFocus: false, refetchOnMount: "always", refetchInterval: 60_000 });
  const events = useMemo(() => eventsQuery.data ?? [], [eventsQuery.data]);
  const hasResolvedEvents = eventsQuery.data !== undefined;
  const showEventsLoading = eventsQuery.isLoading && !hasResolvedEvents && !eventsQuery.isError;
  const activeFilterCount = [filters.day, filters.city !== "Todas" ? filters.city : "", filters.category !== "Todas" ? filters.category : "", filters.genre, filters.venue].filter(Boolean).length;
  const updateFilter = (key: keyof Filters, value: string) => setFilters(previous => ({ ...previous, [key]: value }));
  const clearFilters = () => setFilters(defaultFilters);
  const scrollToFilters = () => document.getElementById("filtros")?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <main className="min-h-screen bg-white pb-28 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="sticky top-0 z-20 border-b border-zinc-200/80 bg-white/95 backdrop-blur-xl dark:border-white/10 dark:bg-zinc-950/95">
        <div className="mx-auto max-w-7xl px-4 py-3 sm:px-6" style={{ paddingTop: "max(0.75rem, env(safe-area-inset-top))" }}>
          <div className="flex items-center justify-between">
            <Link href="/" className="rounded-md bg-zinc-950 px-1.5 py-0.5 text-2xl font-black tracking-[-0.06em] text-white" aria-label="WeekendVibes"><span className="text-[#EA580C]">W</span>eekend<span className="text-[#EA580C]">V</span>ibes.</Link>
            <div className="flex items-center gap-2">
              {user?.role === "admin" && <Link href="/admin/health" className="hidden min-h-11 items-center rounded-full border border-orange-300/30 bg-orange-300/10 px-3 text-[10px] font-black uppercase tracking-[0.12em] text-orange-100 transition hover:border-orange-200/60 hover:bg-orange-300/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-200 sm:inline-flex">Painel Administrativo</Link>}
              <button type="button" onClick={() => toggleTheme?.()} aria-pressed={theme === "dark"} aria-label={theme === "dark" ? "Desativar modo escuro e ativar tema claro" : "Ativar modo escuro tropical"} className="theme-toggle inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-zinc-200 bg-zinc-100 px-3 text-orange-700 dark:border-white/10 dark:bg-white/[0.05] dark:text-yellow-200 transition hover:-translate-y-0.5 hover:border-yellow-200/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yellow-300"><span aria-hidden="true">{theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}</span><span className="sr-only sm:not-sr-only sm:text-[10px] sm:font-black sm:uppercase sm:tracking-[0.14em]">{theme === "dark" ? "Escuro" : "Claro"}</span></button>
              <button type="button" onClick={() => toggleContrast?.()} aria-pressed={highContrast} aria-label={highContrast ? "Desativar alto contraste" : "Ativar alto contraste"} className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-zinc-200 bg-zinc-100 text-orange-700 dark:border-white/10 dark:bg-white/[0.06] dark:text-yellow-200 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yellow-300"><Contrast size={17} /></button>
              <div className="hidden items-center gap-2 text-xs font-bold uppercase tracking-wider text-zinc-700 sm:flex dark:text-zinc-400"><MapPin size={15} className="text-orange-300" /> Baixada Santista</div>
            </div>
          </div>
          <nav aria-label="Descobrir eventos" className="-mx-1 mt-3 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none]">
            {temporalFilters.map(filter => <div key={filter.value || "todos"} className="flex shrink-0 flex-col items-center"><button type="button" aria-pressed={filters.day === filter.value} onClick={() => updateFilter("day", filter.value)} className={`min-h-10 shrink-0 rounded-full border px-4 text-xs font-black transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 ${filters.day === filter.value ? "border-orange-600 bg-orange-600 text-zinc-950 shadow-[0_8px_22px_-12px_rgba(234,88,12,.8)] hover:border-orange-700 hover:bg-orange-700 hover:text-white" : "border-zinc-200 bg-zinc-100/80 text-zinc-600 hover:border-orange-600/50 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-300"}`}>{filter.label}</button><span aria-hidden="true" className={`mt-1 h-0.5 w-7 rounded-full ${filters.day === filter.value ? "bg-[#EA580C]" : "bg-transparent"}`} /></div>)}
          </nav>
        </div>
      </header>

      <section className="relative overflow-hidden border-b border-zinc-200 px-4 pb-10 pt-12 dark:border-white/10 sm:px-6 sm:pt-16">
        <div className="absolute left-0 top-0 h-px w-24 bg-[#EA580C]" />
        <div className="relative mx-auto max-w-7xl">
          <div className="mb-5 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.22em] text-[#EA580C]"><Sparkles size={14} /> Seu fim de semana começa aqui</div>
          <h1 className="max-w-4xl text-5xl font-black leading-[.95] tracking-[-0.07em] text-zinc-900 dark:text-white sm:text-7xl">O que vai <span className="text-[#EA580C]">rolar?</span></h1>
          <p className="mt-5 max-w-xl text-base leading-relaxed text-zinc-600 dark:text-zinc-400">Shows, baladas e música para viver Santos e Guarujá do jeito que o seu fim de semana merece.</p>
        </div>
      </section>

      <section id="filtros" aria-labelledby="filtros-heading" className="mx-auto max-w-7xl scroll-mt-24 px-4 pt-8 sm:px-6">
        <div className="mb-5 flex items-end justify-between gap-3"><div><p className="text-xs font-black uppercase tracking-[0.2em] text-[#EA580C]">Encontre seu rolê</p><h2 id="filtros-heading" className="mt-1 text-3xl font-black tracking-tight text-zinc-900 dark:text-white">Escolha a vibe</h2></div>{activeFilterCount > 0 && <button type="button" onClick={clearFilters} className="min-h-10 shrink-0 rounded-full border border-orange-300/40 px-4 text-xs font-black text-orange-700 transition hover:bg-orange-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 dark:text-orange-200 dark:hover:bg-orange-300/10">Limpar filtros</button>}</div>
        <div className="space-y-3">
          <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]" aria-label="Filtrar por dia">{temporalFilters.map(item => <button type="button" key={item.value || "todos"} aria-pressed={filters.day === item.value} onClick={() => updateFilter("day", item.value)} className={`shrink-0 rounded-full border px-5 py-2.5 text-sm font-black transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 ${filters.day === item.value ? "border-orange-600 bg-orange-600 text-zinc-950 hover:border-orange-700 hover:bg-orange-700 hover:text-white" : "border-zinc-200 bg-zinc-50 text-zinc-700 hover:border-orange-600/50 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-300"}`}>{item.label}</button>)}</div>
          <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]" aria-label="Filtrar por cidade">{cities.map(item => <button type="button" key={item} aria-pressed={filters.city === item} onClick={() => updateFilter("city", item)} className={`shrink-0 rounded-full border px-4 py-2 text-xs font-bold uppercase tracking-wider transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 ${filters.city === item ? "border-[#EA580C] bg-[#EA580C]/15 text-white" : "border-zinc-200 text-zinc-600 hover:border-orange-600/50 hover:text-zinc-900 dark:border-white/10 dark:text-zinc-500 dark:hover:text-zinc-200"}`}>{item}</button>)}</div>
          <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]" aria-label="Filtrar por categoria">{categories.map(item => <button type="button" key={item} aria-pressed={filters.category === item} onClick={() => updateFilter("category", item)} className={`shrink-0 rounded-full border px-4 py-2 text-xs font-bold uppercase tracking-wider transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 ${filters.category === item ? "border-[#EA580C] bg-[#EA580C]/15 text-white" : "border-zinc-200 text-zinc-600 hover:border-orange-600/50 hover:text-zinc-900 dark:border-white/10 dark:text-zinc-500 dark:hover:text-zinc-200"}`}>{item === "evento_musical" ? "Música" : item}</button>)}</div>
          <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]" aria-label="Filtrar por vibe">{genres.map(item => <button type="button" key={item.value || "todas-vibes"} aria-pressed={filters.genre === item.value} onClick={() => updateFilter("genre", item.value)} className={`shrink-0 rounded-full border px-4 py-2 text-xs font-bold uppercase tracking-wider transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 ${filters.genre === item.value ? "border-[#EA580C] bg-[#EA580C]/15 text-white" : "border-zinc-200 text-zinc-600 hover:border-orange-600/50 hover:text-zinc-900 dark:border-white/10 dark:text-zinc-500 dark:hover:text-zinc-200"}`}>{item.label}</button>)}</div>
        </div>
        <div className="mt-8 mb-6 flex items-end justify-between gap-3 border-b border-zinc-200 pb-4 dark:border-white/10"><div><p className="text-xs font-black uppercase tracking-[0.2em] text-[#EA580C]">Agenda em destaque</p><h2 className="mt-1 text-3xl font-black tracking-tight text-zinc-900 dark:text-white">Rolês para você</h2></div><span className="text-sm text-zinc-600 dark:text-zinc-500">{events.length} eventos</span></div>
        {showEventsLoading && <div role="status" aria-live="polite"><EventGridSkeleton count={4} /></div>}
        {eventsQuery.isError && <div className="flex items-start gap-3 rounded-3xl border border-orange-300/20 bg-orange-300/10 p-6 text-orange-100"><WifiOff className="mt-1 shrink-0" /><div><p className="font-black">A agenda está temporariamente offline.</p><p className="mt-1 text-sm text-orange-100/70">Tente novamente em instantes ou ajuste os filtros.</p></div></div>}
        {hasResolvedEvents && !eventsQuery.isError && events.length === 0 && <div className="rounded-3xl border border-orange-300/20 bg-gradient-to-br from-orange-300/[0.09] to-fuchsia-400/[0.06] p-7 text-center sm:p-10"><div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-orange-200/20 bg-orange-300/10 text-orange-200"><CalendarSearch size={22} /></div><h3 className="mt-4 text-lg font-black text-white">Nenhum evento encontrado com esses filtros.</h3><p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-zinc-400">Tente limpar os filtros ou explorar outra janela para descobrir novas opções.</p><button type="button" onClick={clearFilters} className="mt-5 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-orange-300 px-5 py-3 text-sm font-black text-zinc-950 transition hover:bg-orange-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-200"><CalendarSearch size={16} /> Limpar filtros</button></div>}
        {hasResolvedEvents && !eventsQuery.isError && events.length > 0 && <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">{events.map(event => <EventCard key={event.id} event={event} />)}</div>}
      </section>

      <TodayEvents />
      <VenueSpotlight selectedVenue={filters.venue} onSelect={venue => updateFilter("venue", venue)} events={events} dynamicVenues={activeVenues} />
      <SiteFooter />
      <MobileBottomNav onFilters={scrollToFilters} />
    </main>
  );
}
