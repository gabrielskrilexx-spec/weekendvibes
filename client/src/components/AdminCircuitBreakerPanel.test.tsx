import React from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import AdminCircuitBreakerPanel from "./AdminCircuitBreakerPanel";

const refetch = vi.fn();
const reset = vi.fn();
const reactivate = vi.fn();

vi.mock("@/lib/trpc", () => ({
  trpc: {
    circuitBreaker: {
      statuses: { useQuery: () => ({ data: [
        { sourceKey: "instagram:ativahouse", name: "Ativa House", kind: "instagram", circuitState: "open", circuitFailureCount: 3, consecutiveFailureCount: 3, circuitOpenedAt: new Date("2026-08-22T12:00:00Z"), circuitNextAttemptAt: new Date("2026-08-23T06:00:00Z"), circuitLastError: "HTTP 403: perfil pausado", lastHttpStatus: 403, lastFailureReason: "403 - Proibido", lastStatus: "failed", lastMessage: "HTTP 403" },
        { sourceKey: "public:ingresse", name: "Ingresse", kind: "public", circuitState: "half_open", circuitFailureCount: 3, consecutiveFailureCount: 3, circuitOpenedAt: new Date("2026-08-22T12:00:00Z"), circuitNextAttemptAt: new Date("2026-08-23T06:00:00Z"), circuitLastError: null, lastHttpStatus: 502, lastFailureReason: "502 - Erro do provedor", lastStatus: "failed", lastMessage: "HTTP 502" },
        { sourceKey: "public:blackpass", name: "Black Pass", kind: "public", circuitState: "closed", circuitFailureCount: 0, consecutiveFailureCount: 2, circuitOpenedAt: null, circuitNextAttemptAt: null, circuitLastError: "HTTP 404", lastHttpStatus: 404, lastFailureReason: "404 - Falha HTTP", lastStatus: "failed", lastMessage: "HTTP 404" },
        { sourceKey: "public:articket", name: "ArTicket", kind: "public", circuitState: "closed", circuitFailureCount: 0, consecutiveFailureCount: 1, circuitOpenedAt: null, circuitNextAttemptAt: null, circuitLastError: "Tempo limite excedido", lastHttpStatus: null, lastFailureReason: "Falha de rede", lastStatus: "failed", lastMessage: "timeout" },
      ], isLoading: false, isError: false, isFetching: false, refetch }) },
      resetActive: { useMutation: () => ({ isPending: false, mutate: reset }) },
      reactivateAndTest: { useMutation: () => ({ isPending: false, mutate: reactivate }) },
    },
  },
}));

describe("AdminCircuitBreakerPanel", () => {
  it("confirma e dispara o reset das fontes ativas", async () => {
    const confirmSpy = vi.fn().mockReturnValue(true);
    vi.stubGlobal("window", { confirm: confirmSpy });
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<AdminCircuitBreakerPanel />); });
    const button = tree!.root.findByProps({ children: "Resetar fontes ativas" });
    await act(async () => { button.props.onClick(); });
    expect(confirmSpy).toHaveBeenCalledWith("Resetar o Circuit Breaker de todas as fontes ativas? Isso remove o cooldown e preserva a freshness já registrada.");
    expect(reset).toHaveBeenCalledWith();
    vi.unstubAllGlobals();
  });

  it("confirma e dispara o teste controlado apenas para a fonte pausada", async () => {
    const confirmSpy = vi.fn().mockReturnValue(true);
    vi.stubGlobal("window", { confirm: confirmSpy });
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<AdminCircuitBreakerPanel />); });
    const button = tree!.root.findByProps({ children: "Reativar e testar" });
    await act(async () => { button.props.onClick(); });
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining("Testar e reativar Ativa House"));
    expect(reactivate).toHaveBeenCalledWith({ sourceKey: "instagram:ativahouse" });
    vi.unstubAllGlobals();
  });

  it("exibe separadamente falha recente, falhas consecutivas e falhas críticas do circuito", async () => {
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<AdminCircuitBreakerPanel />); });
    const badges = tree!.root.findAll(node => typeof node.props["aria-label"] === "string");
    expect(badges.map(node => node.props["aria-label"])).toEqual(expect.arrayContaining([
      expect.stringContaining("PAUSADO: CIRCUIT OPEN"),
      expect.stringContaining("HALF-OPEN · TESTE"),
      expect.stringContaining("FALHA RECENTE"),
    ]));
    const rendered = JSON.stringify(tree!.toJSON());
    expect(rendered).toContain("Falhas consecutivas registradas:");
    expect(rendered).toContain("Falhas críticas do circuito:");
    expect(rendered).toContain("HTTP 404");
    expect(rendered).toContain("Tempo limite excedido");
    expect(rendered).toContain("A fonte atingiu três falhas críticas consecutivas");
    expect(rendered).toContain("O cooldown terminou");
  });
});
