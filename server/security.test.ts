import { describe, expect, it, vi } from "vitest";
const { claimRateLimitRequest } = vi.hoisted(() => ({ claimRateLimitRequest: vi.fn() }));
vi.mock("./db", () => ({ claimRateLimitRequest }));
import { getSessionCookieOptions } from "./_core/cookies";
import { applySecurityHeaders, createRateLimit, createStrictCors, redactError } from "./_core/security";
import { isSafeStorageKey } from "./_core/storageProxy";

describe("security boundaries", () => {
  it("uses secure cross-site cookies only for HTTPS requests", () => {
    expect(getSessionCookieOptions({ protocol: "https", headers: {} } as any)).toMatchObject({
      secure: true,
      sameSite: "lax",
      httpOnly: true,
    });
    expect(getSessionCookieOptions({ protocol: "http", headers: {} } as any)).toMatchObject({
      secure: false,
      sameSite: "lax",
      httpOnly: true,
    });
  });

  it("rejects traversal and control characters in storage keys", () => {
    expect(isSafeStorageKey("events/poster.webp")).toBe(true);
    expect(isSafeStorageKey("../secrets.txt")).toBe(false);
    expect(isSafeStorageKey("events/\u0000poster.webp")).toBe(false);
    expect(isSafeStorageKey("a".repeat(513))).toBe(false);
  });

  it("limits requests with a retry hint and never exposes a token", async () => {
    claimRateLimitRequest
      .mockResolvedValueOnce({ requestCount: 1, resetAt: new Date(Date.now() + 60_000) })
      .mockResolvedValueOnce({ requestCount: 2, resetAt: new Date(Date.now() + 60_000) });
    const middleware = createRateLimit({ windowMs: 60_000, max: 1, name: "test" });
    const response = createResponse();
    const request = { ip: "203.0.113.10" } as any;
    let nextCalls = 0;
    await middleware(request, response as any, () => { nextCalls += 1; });
    await middleware(request, response as any, () => { nextCalls += 1; });
    expect(nextCalls).toBe(1);
    expect(response.statusCode).toBe(429);
    expect(response.body).toEqual({ error: "too_many_requests" });
    expect(JSON.stringify(response.body)).not.toContain("token");
  });

  it("fails closed with 503 when persistence is unavailable for a sensitive limiter", async () => {
    claimRateLimitRequest.mockResolvedValueOnce(null);
    const middleware = createRateLimit({ windowMs: 60_000, max: 10, name: "admin", failClosed: true });
    const response = createResponse();
    let nextCalls = 0;
    await middleware({ ip: "203.0.113.11" } as any, response as any, () => { nextCalls += 1; });
    expect(response.statusCode).toBe(503);
    expect(response.body).toEqual({ error: "rate_limit_unavailable" });
    expect(nextCalls).toBe(0);
  });

  it("fails closed when the rate-limit store throws a database error", async () => {
    claimRateLimitRequest.mockRejectedValueOnce(new Error("database unavailable"));
    const middleware = createRateLimit({ windowMs: 60_000, max: 10, name: "oauth", failClosed: true });
    const response = createResponse();
    await middleware({ ip: "203.0.113.12" } as any, response as any, vi.fn());
    expect(response.statusCode).toBe(503);
    expect(response.body).toEqual({ error: "rate_limit_unavailable" });
  });

  it("uses an in-memory fallback only in development when persistence is unavailable", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    claimRateLimitRequest.mockResolvedValueOnce(null);
    const middleware = createRateLimit({ windowMs: 60_000, max: 10, name: "oauth", failClosed: true });
    const response = createResponse();
    let nextCalls = 0;
    try {
      await middleware({ ip: "203.0.113.13" } as any, response as any, () => { nextCalls += 1; });
      expect(response.statusCode).toBe(200);
      expect(nextCalls).toBe(1);
      expect(response.headers["X-RateLimit-Remaining"]).toBe("9");
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it("allows only configured or local origins and rejects wildcard CORS", () => {
    const middleware = createStrictCors();
    const allowed = createResponse();
    middleware({ headers: { origin: "http://localhost:3000" }, method: "GET" } as any, allowed as any, () => undefined);
    expect(allowed.headers["Access-Control-Allow-Origin"]).toBe("http://localhost:3000");

    const rejected = createResponse();
    middleware({ headers: { origin: "https://evil.example" }, method: "GET" } as any, rejected as any, () => undefined);
    expect(rejected.statusCode).toBe(403);
    expect(rejected.headers["Access-Control-Allow-Origin"]).toBeUndefined();
  });

  it("allows the forwarded public preview origin without allowing an unrelated origin", () => {
    const middleware = createStrictCors();
    const allowed = createResponse();
    middleware({ method: "POST", protocol: "http", headers: { origin: "https://preview.example.manus.computer", "x-forwarded-host": "preview.example.manus.computer", "x-forwarded-proto": "https" } } as any, allowed as any, () => undefined);
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers["Access-Control-Allow-Origin"]).toBe("https://preview.example.manus.computer");

    const rejected = createResponse();
    middleware({ method: "POST", protocol: "http", headers: { origin: "https://evil.example", "x-forwarded-host": "preview.example.manus.computer", "x-forwarded-proto": "https" } } as any, rejected as any, () => undefined);
    expect(rejected.statusCode).toBe(403);
  });

  it("sets browser security headers and redacts internal errors", () => {
    const response = createResponse();
    applySecurityHeaders({ protocol: "https", headers: { "x-forwarded-proto": "https" } } as any, response as any);
    expect(response.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(response.headers["X-Frame-Options"]).toBe("DENY");
    expect(response.headers["Content-Security-Policy-Report-Only"]).toContain("frame-ancestors 'none'");
    expect(response.headers["Content-Security-Policy-Report-Only"]).toContain("https://cdn.articket.com.br");
    expect(response.headers["Content-Security-Policy-Report-Only"]).toContain("https://a.tile.openstreetmap.org");
    expect(response.headers["Content-Security-Policy-Report-Only"]).toMatch(/script-src[^;]*'nonce-[^']+'/);
    expect(response.headers["Content-Security-Policy-Report-Only"]).not.toContain("script-src 'unsafe-inline'");
    expect(redactError(new Error("password=secret token=abc"))).toEqual({ name: "Error", code: "internal_error" });
  });

  function createResponse() {
    const headers: Record<string, string> = {};
    return {
      headers,
      statusCode: 200,
      body: undefined as unknown,
      setHeader(name: string, value: string) { headers[name] = value; },
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; },
      end() { return this; },
    };
  }
});

// Keep this file deterministic: it must not call external services or the database.
