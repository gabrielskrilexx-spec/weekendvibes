import { describe, expect, it } from "vitest";
import { buildNonJsonTrpcErrorBody, nonJsonTransportMessage, normalizeTrpcTransportResponse } from "./trpcTransport";

describe("trpc transport fallback", () => {
  it("retorna mensagem acionável para timeout da Vercel", () => {
    expect(nonJsonTransportMessage(504)).toContain("Tempo limite da varredura atingido na Vercel (504)");
  });

  it("preserva os IDs de uma requisição tRPC em lote", () => {
    const payload = buildNonJsonTrpcErrorBody(504, JSON.stringify([{ id: 7 }, { id: "source-2" }]));
    expect(payload).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 7, error: expect.objectContaining({ json: expect.objectContaining({ data: expect.objectContaining({ code: "TIMEOUT" }) }) }) }),
      expect.objectContaining({ id: "source-2" }),
    ]));
  });

  it("converte resposta text/plain em JSON tRPC sem alterar resposta JSON", async () => {
    const textResponse = await normalizeTrpcTransportResponse(new Response("Gateway Timeout", { status: 504, headers: { "content-type": "text/plain" } }), JSON.stringify({ id: 3 }));
    expect(textResponse.headers.get("content-type")).toContain("application/json");
    expect(await textResponse.json()).toMatchObject({ id: 3, error: { json: { message: expect.stringContaining("504") } } });

    const jsonResponse = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    await expect(normalizeTrpcTransportResponse(jsonResponse, JSON.stringify({ id: 3 }))).resolves.toBe(jsonResponse);
  });
});
