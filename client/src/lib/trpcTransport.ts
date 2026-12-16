type TrpcRequest = { id?: number | string | null };

type TrpcErrorEnvelope = {
  id: number | string | null;
  error: {
    json: {
      message: string;
      code: number;
      data: { code: string; httpStatus: number };
    };
  };
};

function requestIds(body: BodyInit | null | undefined): TrpcRequest[] {
  if (typeof body !== "string") return [{ id: null }];
  try {
    const parsed = JSON.parse(body) as unknown;
    return Array.isArray(parsed) ? parsed as TrpcRequest[] : [parsed as TrpcRequest];
  } catch {
    return [{ id: null }];
  }
}

export function nonJsonTransportMessage(status: number): string {
  if (status === 504) return "Tempo limite da varredura atingido na Vercel (504). Tente rodar novamente ou verifique o histórico de execuções.";
  if (status === 502) return "O gateway da Vercel interrompeu a varredura (502). Tente novamente ou consulte o histórico de execuções.";
  if (status >= 500) return `A varredura não pôde ser concluída no servidor (HTTP ${status}). Consulte o histórico de execuções e tente novamente.`;
  return `O servidor retornou uma resposta inválida (HTTP ${status}). Tente novamente.`;
}

export function buildNonJsonTrpcErrorBody(status: number, body: BodyInit | null | undefined): TrpcErrorEnvelope | TrpcErrorEnvelope[] {
  const message = nonJsonTransportMessage(status);
  const envelopes = requestIds(body).map(request => ({
    id: request.id ?? null,
    error: {
      json: {
        message,
        code: -32603,
        data: { code: status === 504 ? "TIMEOUT" : "INTERNAL_SERVER_ERROR", httpStatus: status },
      },
    },
  }));
  return Array.isArray(typeof body === "string" ? (() => { try { return JSON.parse(body); } catch { return null; } })() : null) ? envelopes : envelopes[0];
}

export async function normalizeTrpcTransportResponse(response: Response, body: BodyInit | null | undefined): Promise<Response> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json") || contentType.includes("application/jsonl")) return response;
  return new Response(JSON.stringify(buildNonJsonTrpcErrorBody(response.status, body)), {
    status: response.status || 500,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
