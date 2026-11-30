import React from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import AdminHealthPanel from "./AdminHealthPanel";

let reportState: any = { isLoading: false, isError: false, data: { runs: [{ durationMs: 1200, httpStatus: 200, importedCount: 2, counts: JSON.stringify({ read: 4, persisted: 2 }), startedAt: "2026-08-20T12:00:00.000Z" }], metaStatus: { status: "active", lastSuccessfulSync: "2026-08-20T12:01:00.000Z" } } };
const refetch = vi.fn();

vi.mock("@/lib/trpc", () => ({
  trpc: { ingestionReports: { summary: { useQuery: () => ({ ...reportState, refetch }) } } },
}));

describe("AdminHealthPanel", () => {
  it("não exibe métricas zeradas durante loading", async () => {
    reportState = { isLoading: true, isError: false, data: undefined };
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<AdminHealthPanel />); });
    const markup = JSON.stringify(tree!.toJSON());
    expect(markup).toContain("Carregando o resumo de saúde");
    expect(markup).not.toContain("Mídias lidas");
    reportState = { isLoading: false, isError: false, data: { runs: [], metaStatus: { status: "never" } } };
  });

  it("exibe erro e permite retry", async () => {
    reportState = { isLoading: false, isError: true, error: new Error("falha de banco"), data: undefined };
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<AdminHealthPanel />); });
    expect(JSON.stringify(tree!.toJSON())).toContain("Não foi possível carregar o resumo de saúde");
    const button = tree!.root.findAllByType("button").find(item => (Array.isArray(item.props.children) ? item.props.children : [item.props.children]).some(child => typeof child === "string" && child.includes("Tentar novamente")));
    expect(button).toBeDefined();
    await act(async () => { button!.props.onClick(); });
    expect(refetch).toHaveBeenCalled();
  });

  it("renderiza métricas somente após uma resposta válida", async () => {
    reportState = { isLoading: false, isError: false, data: { runs: [{ durationMs: 1200, httpStatus: 200, importedCount: 2, counts: JSON.stringify({ read: 4, persisted: 2 }), startedAt: "2026-08-20T12:00:00.000Z" }], metaStatus: { status: "active", lastSuccessfulSync: "2026-08-20T12:01:00.000Z" } } };
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<AdminHealthPanel />); });
    expect(JSON.stringify(tree!.toJSON())).toContain("Mídias lidas");
    expect(JSON.stringify(tree!.toJSON())).toContain("Persistidos");
  });
});
