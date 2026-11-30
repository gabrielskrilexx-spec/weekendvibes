import React from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import LocationAliasesPanel from "./LocationAliasesPanel";

let aliasesState: any = { isLoading: false, isError: false, data: [{ id: 1, alias: "O BĒCO", canonicalName: "O Beco", city: "Santos", isActive: 1 }] };
const refetch = vi.fn();

vi.mock("@/lib/trpc", () => ({
  trpc: {
    locationAliases: {
      list: { useQuery: () => ({ ...aliasesState, refetch }) },
      create: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      update: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
    },
    useUtils: () => ({ locationAliases: { list: { invalidate: vi.fn() } } }),
  },
}));

vi.mock("@/lib/admin-rest", () => ({ postAdminJson: vi.fn() }));

describe("LocationAliasesPanel", () => {
  it("exibe loading sem confundir com lista vazia", async () => {
    aliasesState = { isLoading: true, isError: false, data: undefined };
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<LocationAliasesPanel />); });
    const markup = JSON.stringify(tree!.toJSON());
    expect(markup).toContain("Carregando aliases");
    expect(markup).not.toContain("Nenhum alias cadastrado");
  });

  it("exibe erro inicial e permite tentar novamente", async () => {
    aliasesState = { isLoading: false, isError: true, error: new Error("falha de banco"), data: undefined };
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<LocationAliasesPanel />); });
    expect(JSON.stringify(tree!.toJSON())).toContain("Não foi possível carregar os aliases");
    const retry = tree!.root.findAllByType("button").find(item => (Array.isArray(item.props.children) ? item.props.children : [item.props.children]).some(child => typeof child === "string" && child.includes("Tentar novamente")));
    expect(retry).toBeDefined();
    await act(async () => { retry!.props.onClick(); });
    expect(refetch).toHaveBeenCalled();
  });

  it("mantém empty state apenas para resposta bem-sucedida vazia", async () => {
    aliasesState = { isLoading: false, isError: false, data: [] };
    let tree: ReturnType<typeof create>;
    await act(async () => { tree = create(<LocationAliasesPanel />); });
    expect(JSON.stringify(tree!.toJSON())).toContain("Nenhum alias cadastrado");
  });
});
