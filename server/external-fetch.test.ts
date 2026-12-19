import { describe, expect, it, vi } from "vitest";
import { ExternalFetchError, fetchExternal, isBlockedExternalResponse, readExternalBody, sanitizeExternalFetchError, shouldRetryExternalFetch } from "./external-fetch";

describe("external fetch hardening", () => {
  it("adds browser-like headers and preserves a structured HTTP status", async () => {
    const response = new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchExternal("https://example.test/events", { headers: { accept: "application/json" } }, 100, true);
    expect(fetchMock).toHaveBeenCalledWith("https://example.test/events", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(request.headers).get("user-agent")).toContain("WeekendVibesBot");
    expect(result.status).toBe(403);
    vi.unstubAllGlobals();
  });

  it("converts network failures and timeouts to sanitized errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    await expect(fetchExternal("https://example.test", {}, 100)).rejects.toMatchObject({ code: "NETWORK_ERROR", statusCode: null });
    expect(sanitizeExternalFetchError(new ExternalFetchError("Fonte externa respondeu HTTP 502", "HTTP_ERROR", 502))).toMatchObject({ code: "HTTP_ERROR", status: 502 });
    vi.unstubAllGlobals();
  });

  it("retries one transient network failure and then succeeds", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchExternal("https://example.test/retry", {}, 100)).resolves.toMatchObject({ status: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("honors a one-attempt budget for slow ticketing sources", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchExternal("https://articket.example/events", {}, 15_000, false, undefined, { maxAttempts: 1 })).rejects.toMatchObject({ code: "NETWORK_ERROR", attempts: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("never retries an HTTP block or a caller cancellation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("Forbidden", { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchExternal("https://example.test/blocked", {}, 100)).rejects.toMatchObject({ code: "HTTP_ERROR", statusCode: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    controller.abort();
    expect(shouldRetryExternalFetch(new ExternalFetchError("timeout", "TIMEOUT"), controller.signal)).toBe(false);
    vi.unstubAllGlobals();
  });

  it("classifies blocked bodies without exposing their content", () => {
    expect(isBlockedExternalResponse(200, "<html><body>Cloudflare challenge</body></html>")).toBe(true);
    expect(isBlockedExternalResponse(403, "")).toBe(true);
    expect(isBlockedExternalResponse(502, "bad gateway")).toBe(true);
    expect(isBlockedExternalResponse(200, "evento público válido")).toBe(false);
  });

  it("preserves a public-platform 403 as a structured HTTP error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Forbidden", { status: 403 })));
    await expect(fetchExternal("https://platform.example/public-events", {}, 100)).rejects.toMatchObject({
      code: "HTTP_ERROR",
      statusCode: 403,
    });
    vi.unstubAllGlobals();
  });

  it("classifies blocked HTTP errors as sandbox-restricted outside production", async () => {
    const { isSandboxRestrictedError } = await import("./external-fetch");
    expect(isSandboxRestrictedError(new ExternalFetchError("HTTP 502", "HTTP_ERROR", 502))).toBe(true);
    expect(isSandboxRestrictedError(new ExternalFetchError("HTTP 403", "HTTP_ERROR", 403))).toBe(true);
  });

  it("returns a sanitized error when the response body cannot be read", async () => {
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, "text", { value: vi.fn().mockRejectedValue(new Error("socket closed")) });
    await expect(readExternalBody(response)).rejects.toMatchObject({ code: "NETWORK_ERROR", statusCode: 200 });
  });

  it("keeps the upstream timeout active until a stalled response body is consumed", async () => {
    const fetchMock = vi.fn().mockImplementation((_input: string, init?: RequestInit) => Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          controller.error(error);
        }, { once: true });
      },
    }), { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchExternal("https://ticketing.example/events", {}, 10);
    await expect(readExternalBody(response)).rejects.toMatchObject({ code: "TIMEOUT", statusCode: 200 });
    vi.unstubAllGlobals();
  });

  it("aborts the underlying fetch when the caller signal is cancelled", async () => {
    const fetchMock = vi.fn().mockImplementation((_input: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const request = fetchExternal("https://public.example/events", {}, 10_000, false, controller.signal);
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(controller.signal.aborted).toBe(true);
    vi.unstubAllGlobals();
  });
});
