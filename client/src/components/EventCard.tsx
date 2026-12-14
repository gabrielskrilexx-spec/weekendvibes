import React, { useState } from "react";
import { ArrowUpRight, CalendarDays, Info, Instagram, MapPin, Share2, Ticket, TicketX } from "lucide-react";
import { Link } from "wouter";
import type { Event } from "../../../drizzle/schema";
import FavoriteReminderControls from "./FavoriteReminderControls";
import { responsiveImageProps, EVENT_CARD_IMAGE_SIZES } from "@/lib/responsiveImages";
import { sanitizeEventText } from "../../../shared/event-text";
import { resolveEventCoverImage as resolveSharedEventCoverImage, resolveVenueCoverFallback } from "../../../shared/event-media";
import { isInstagramEvent, resolveEventActionCta } from "@/lib/event-action";
import { canonicalEventUrl, shareEventLink } from "@/lib/event-share";
import { trackEngagement } from "@/lib/analytics";
import { formatEventDate, formatEventTime } from "@/lib/date-format";

const genreLabels: Record<string, string> = { funk: "Funk", house_eletronica: "House/Eletrônica", samba_pagode: "Samba/Pagode", rap_trap: "Rap/Trap" };
const categoryColors: Record<string, string> = { show: "bg-orange-100 text-orange-800 border-orange-200 dark:bg-orange-400/15 dark:text-orange-200 dark:border-orange-300/20", balada: "bg-fuchsia-100 text-fuchsia-800 border-fuchsia-200 dark:bg-fuchsia-400/15 dark:text-fuchsia-200 dark:border-fuchsia-300/20", evento_musical: "bg-yellow-100 text-yellow-800 border-yellow-200 dark:bg-yellow-300/15 dark:text-yellow-100 dark:border-yellow-200/20" };
export function resolveEventCoverImage(event: Pick<Event, "imageUrl" | "locationName" | "sourceType" | "title" | "category" | "sourceUrl">) {
  return resolveSharedEventCoverImage(event);
}

export function getEventPriceLabel(event: Pick<Event, "priceCents" | "priceNote" | "ticketStatus"> & Partial<Pick<Event, "sourceType" | "sourceUrl">> & { ticketUrl?: string | null }) {
  const note = event.priceNote?.trim() ?? "";
  if (/r\$\s*0(?:[,.]00)?|gr[aá]tis|gratuito|free/i.test(note) || (event.priceCents === 0 && event.ticketStatus !== "unknown")) return "Gratuito";
  if (!note && isInstagramEvent(event) && (event.ticketStatus === "unknown" || event.priceCents === undefined || event.priceCents === null)) return resolveEventActionCta(event).kind === "instagram" ? "Consultar no Instagram" : "Consultar valores";
  if (!note && (event.ticketStatus === "unknown" || event.priceCents === undefined || event.priceCents === null)) return "Consultar valores";
  if (note) return note;
  if (event.priceCents > 0) return `A partir de R$ ${(event.priceCents / 100).toFixed(2).replace(".", ",")}`;
  return "Consultar valores";
}

export default function EventCard({ event }: { event: Event }) {
  const date = new Date(event.eventDate);
  const [imageFailed, setImageFailed] = useState(false);
  const [imageOverride, setImageOverride] = useState<string | null>(null);
  const [shareMessage, setShareMessage] = useState("");
  const resolvedImage = resolveEventCoverImage(event);
  const image = imageOverride || resolvedImage;
  const fallbackImage = resolveVenueCoverFallback(event);
  const action = resolveEventActionCta(event as Event & { ticketUrl?: string | null });
  const description = sanitizeEventText(event.description) || "Descubra os detalhes deste rolê na página do evento.";
  const imageProps = image ? responsiveImageProps(image, EVENT_CARD_IMAGE_SIZES) : null;
  const isSoldOut = event.ticketStatus === "sold_out" || (event.ticketStatus === undefined && (event.priceNote?.toLowerCase().includes("vendas encerradas") ?? false));
  const priceLabel = getEventPriceLabel(event);
  const handleShare = async () => {
    const url = canonicalEventUrl(event.id);
    const result = await shareEventLink({ title: event.title, text: `Confira ${event.title} no WeekendVibes — ${event.locationName}, ${event.city}.`, url }, { share: navigator.share?.bind(navigator), writeText: text => navigator.clipboard.writeText(text) });
    setShareMessage(result === "copied" ? "Link do evento copiado!" : result === "cancelled" ? "Compartilhamento cancelado" : "Compartilhado!");
  };
  return (
    <article className="content-fade-in group flex h-full flex-col overflow-hidden rounded-[24px] border border-zinc-200 bg-white shadow-[0_16px_40px_-28px_rgba(168,85,247,.24)] dark:border-white/10 dark:bg-zinc-900/90 dark:shadow-[0_16px_40px_-28px_rgba(168,85,247,.48)] transition-[transform,box-shadow,border-color,background-color] duration-200 ease-out hover:-translate-y-1 hover:scale-[1.012] hover:border-orange-300/60 hover:bg-orange-50 hover:shadow-[0_24px_54px_-24px_rgba(249,115,22,.28)] dark:hover:border-orange-300/45 dark:hover:bg-zinc-900 dark:hover:shadow-[0_24px_54px_-24px_rgba(249,115,22,.48)] focus-within:-translate-y-1 focus-within:scale-[1.006] focus-within:border-orange-400 focus-within:ring-2 focus-within:ring-orange-300/30 dark:focus-within:border-orange-300/55 dark:focus-within:ring-orange-300/25 motion-reduce:transform-none motion-reduce:transition-none">
      <div className="relative h-48 shrink-0 overflow-hidden bg-zinc-100 dark:bg-zinc-800/80">
        {imageProps && !imageFailed ? <img {...imageProps} onError={() => { if (image !== fallbackImage) setImageOverride(fallbackImage); else setImageFailed(true); }} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover transition-[transform,filter] duration-500 ease-out group-hover:scale-105 group-hover:brightness-110 group-hover:saturate-125 motion-reduce:transition-none" /> : <div className="grid h-full place-items-center bg-gradient-to-br from-orange-200 via-fuchsia-200 to-zinc-300 text-zinc-700 dark:from-orange-950 dark:via-fuchsia-950 dark:to-zinc-900 dark:text-zinc-300" role="img" aria-label={`Imagem indisponível para ${event.title}`}><div className="text-center"><CalendarDays size={30} className="mx-auto opacity-70" aria-hidden="true" /><p className="mt-2 text-[10px] font-black uppercase tracking-[0.18em]">Imagem indisponível</p></div></div>}
        <div className="absolute inset-0 bg-gradient-to-t from-zinc-900/90 via-zinc-900/15 to-transparent dark:from-zinc-950 dark:via-zinc-950/15" />
        <span className="absolute left-4 top-4 rounded-full border border-white/25 bg-zinc-900/80 px-3 py-1 text-[11px] font-black uppercase tracking-[0.18em] text-orange-100 dark:border-white/15 dark:bg-zinc-950/70 backdrop-blur">{event.city}</span>
        {isSoldOut && <span aria-label="Ingressos esgotados ou vendas encerradas" className="absolute right-4 top-4 inline-flex items-center gap-1.5 rounded-full border border-rose-200/50 bg-rose-500 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.16em] text-white shadow-[0_8px_24px_-8px_rgba(244,63,94,.9)]"><TicketX size={13} strokeWidth={2.5} /> Esgotado</span>}
        <span className="absolute bottom-4 left-4 rounded-full bg-[#EA580C] px-3 py-1 text-xs font-black text-white">{formatEventDate(date)}</span>
      </div>
      <div className="flex flex-1 flex-col space-y-4 p-5">
        <div className="flex items-start justify-between gap-3"><div className="min-w-0"><h3 className="line-clamp-2 min-h-[3.25rem] text-xl font-black leading-tight tracking-tight text-zinc-900 dark:text-white transition-colors duration-200 group-hover:text-orange-700 dark:group-hover:text-orange-100 motion-reduce:transition-none">{event.title}</h3>{action.kind === "ticket" && <span data-testid="event-source-badge-ticket" aria-label="Fonte: bilheteria externa" className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-orange-300/40 bg-orange-100 px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.14em] text-orange-800 dark:border-orange-300/30 dark:bg-orange-400/15 dark:text-orange-200"><Ticket size={12} aria-hidden="true" /> Bilheteria externa</span>}{action.kind === "instagram" && <span data-testid="event-source-badge-instagram" aria-label="Fonte: publicação do Instagram" className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-fuchsia-300/40 bg-fuchsia-100 px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.14em] text-fuchsia-800 dark:border-fuchsia-300/30 dark:bg-fuchsia-400/15 dark:text-fuchsia-200"><Instagram size={12} aria-hidden="true" /> Publicado no Instagram</span>}</div><ArrowUpRight className="mt-1 shrink-0 text-orange-300 transition-transform duration-200 ease-out group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transform-none" size={20} /></div>
        <p className="line-clamp-2 min-h-[2.75rem] text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">{description}</p>
        <div className="space-y-2 text-sm text-zinc-700 dark:text-zinc-300"><p className="flex items-center gap-2"><CalendarDays size={15} className="text-orange-300" />{formatEventTime(date)}</p><p className="flex items-center gap-2"><MapPin size={15} className="text-fuchsia-300" /><span className="line-clamp-1">{event.locationName}</span></p><p className={`flex items-center gap-2 ${isSoldOut ? "text-rose-200" : ""}`}><span aria-hidden="true">{isInstagramEvent(event) && !event.priceNote && !event.priceCents ? <Info size={15} className={isSoldOut ? "text-rose-300" : "text-yellow-300"} /> : <Ticket size={15} className={isSoldOut ? "text-rose-300" : "text-yellow-300"} />}</span>{priceLabel}</p></div>
        <FavoriteReminderControls eventId={event.id} />
        <div className="mt-auto flex flex-col gap-3"><div className="flex flex-wrap items-center gap-2"><span className={`rounded-full border px-3 py-1 text-[11px] font-bold uppercase tracking-wider ${categoryColors[event.category]}`}>{event.category === "evento_musical" ? "música" : event.category}</span>{event.genre && <span className="rounded-full border border-zinc-200 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-zinc-700 dark:border-white/10 dark:text-zinc-300">{genreLabels[event.genre] ?? event.genre}</span>}</div><div className={`grid grid-cols-1 gap-2 ${action.url ? "sm:grid-cols-2" : ""}`}><Link href={`/evento/${event.id}`} onClick={() => sessionStorage.setItem("weekendvibes-return-position", JSON.stringify({ path: `${window.location.pathname}${window.location.search}`, scrollY: window.scrollY }))} className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-full border border-zinc-200 px-4 py-2 text-xs font-black text-zinc-800 transition hover:border-orange-300/60 hover:bg-orange-50 dark:border-white/10 dark:text-zinc-200 dark:hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-200 motion-reduce:transition-none">Ver detalhes</Link><button data-testid="event-card-share" type="button" onClick={handleShare} className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-full border border-fuchsia-300/40 px-4 py-2 text-xs font-black text-fuchsia-700 transition hover:border-fuchsia-400 hover:bg-fuchsia-50 dark:border-fuchsia-300/30 dark:text-fuchsia-200 dark:hover:bg-fuchsia-400/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-200 motion-reduce:transition-none"><Share2 size={14} /> Compartilhar</button>{action.url ? <a href={action.url} onClick={() => { if (action.kind === "ticket") trackEngagement({ eventType: "ticket_cta_clicked", eventId: event.id, venueSlug: event.locationName, source: "card" }); }} target="_blank" rel="noopener noreferrer" className={`inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-full px-4 py-2 text-xs font-black transition-[transform,background-color,box-shadow] duration-200 ease-out hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-200 motion-reduce:transform-none ${action.kind === "ticket" ? "bg-orange-300 text-zinc-950 hover:bg-orange-200 hover:shadow-[0_8px_20px_-10px_rgba(251,146,60,.9)]" : "bg-fuchsia-500 text-white hover:bg-fuchsia-400 hover:shadow-[0_8px_20px_-10px_rgba(217,70,239,.8)]"}`}>{action.kind === "ticket" ? <Ticket size={14} /> : <Instagram size={14} />} {action.label}</a> : null}</div>{shareMessage && <p role="status" className="text-center text-[11px] font-bold text-fuchsia-700 dark:text-fuchsia-200">{shareMessage}</p>}</div>
      </div>
    </article>
  );
}
