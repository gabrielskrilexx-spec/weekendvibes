import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import VenueSpotlight from "./VenueSpotlight";

const event = { id: 1, title: "Jamboo Session Santos", eventDate: "2030-11-23T20:00:00-03:00", locationName: "Casa 412" } as never;
const curatedVenues = [
  ["guaruja-golf-club", "Guarujá Golf Club"], ["goat", "GOAT"], ["curvao-surf-house", "Curvão Surf House"], ["boteco-almare", "Boteco Al Mare"], ["lucky-scope", "Lucky Scope · Nosso After"], ["praio", "Praiô"], ["praia-verde-beach-club", "Praia Verde Beach Club"], ["flamingos", "Flamingos"], ["vallum-garden", "Vallum Garden"], ["blue-med-convention-center", "Blue Med Convention Center"], ["parque-valongo", "Parque Valongo"], ["casa-412", "Casa 412"], ["laroc-club", "Laroc Club"], ["o-beco", "O Beco"], ["dolores", "Dolores Bar & Restaurante"], ["projac-bar", "Projac Bar"], ["meu-lugar", "Meu Lugar"], ["moby-dick", "Moby Dick"], ["arena-club", "Arena Club"], ["yellow-house", "Yellow House"], ["arena-jequitimar", "Arena Jequitimar"], ["casa-grande-hotel-resort", "Casa Grande Hotel Resort"], ["arcos-do-valongo", "Arcos do Valongo"], ["ativa-house", "Ativa House"], ["osuco", "Osuco"], ["verilonguinho", "Verilonguinho"],
] as const;

function dynamicCatalog() {
  return curatedVenues.map(([slug, canonicalName]) => ({ slug, canonicalName, city: slug === "laroc-club" || slug === "dolores" || slug === "projac-bar" || slug === "lucky-scope" || slug === "praio" || slug === "praia-verde-beach-club" ? "Guarujá" : "Santos", aliases: [canonicalName], query: canonicalName, imageUrl: "https://example.com/venue-cover.jpg", description: "Local oficial da Baixada." }));
}

describe("VenueSpotlight", () => {
  it("exibe os 26 palcos oficiais com imagens e sem venues fora da allowlist", () => {
    const markup = renderToStaticMarkup(<VenueSpotlight selectedVenue="" onSelect={vi.fn()} events={[]} dynamicVenues={dynamicCatalog()} />);
    for (const [, name] of curatedVenues) expect(markup).toContain(name.replaceAll("&", "&amp;"));
    expect(markup.match(/https:\/\/example\.com\/venue-cover\.jpg/g)?.length).toBe(26);
    for (const removed of ["Amazonense", "Klubinho", "Unidos do Morro"]) expect(markup).not.toContain(removed);
    expect(markup).not.toContain("casa-412 · Casa 412");
  });

  it("mantém a vitrine visual quando o catálogo da API ainda não carregou", () => {
    const markup = renderToStaticMarkup(<VenueSpotlight selectedVenue="casa-412" onSelect={vi.fn()} events={[event]} />);
    expect(markup).toContain("Casa 412");
    expect(markup).toContain("/venues/vallum-garden.webp");
    expect(markup).toContain("/images/venues/dolores.jpg");
    expect(markup).toContain("/images/venues/yellow-house.jpg");
    expect(markup).toContain("/images/venues/meu-lugar.jpg");
    expect(markup).toContain("/images/venues/moby-dick.jpg");
    expect(markup).toContain("Ponta da Praia · Santos - SP");
    expect(markup).toContain("Jamboo Session Santos");
    expect(markup).toContain("Rua do Comércio, nº 111 – Centro, Santos/SP (CEP 11010-122)");
  });

  it("não reutiliza a capa do Vallum para Yellow House ou Meu Lugar", () => {
    const markup = renderToStaticMarkup(<VenueSpotlight selectedVenue="" onSelect={vi.fn()} events={[]} />);
    const yellow = markup.match(/src="([^"]+)"[^>]*alt="Foto de Yellow House"/)?.[1];
    const meuLugar = markup.match(/src="([^"]+)"[^>]*alt="Foto de Meu Lugar"/)?.[1];
    const vallum = markup.match(/src="([^"]+)"[^>]*alt="Foto de Vallum Garden"/)?.[1];
    expect(yellow).toBe("/images/venues/yellow-house.jpg");
    expect(meuLugar).toBe("/images/venues/meu-lugar.jpg");
    expect(vallum).toBe("/venues/vallum-garden.webp");
    expect(new Set([yellow, meuLugar, vallum]).size).toBe(3);
  });

  it("formata data e horário no fuso America/Sao_Paulo", () => {
    const utcBoundaryEvent = { id: 2, title: "Evento em horário local", eventDate: "2026-12-13T02:00:00.000Z", locationName: "Casa 412" } as never;
    const markup = renderToStaticMarkup(<VenueSpotlight selectedVenue="casa-412" onSelect={vi.fn()} events={[utcBoundaryEvent]} />);
    expect(markup).toContain("12 de dez.");
    expect(markup).toContain("23:00");
  });
});
