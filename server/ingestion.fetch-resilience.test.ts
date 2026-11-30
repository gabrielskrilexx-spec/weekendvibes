import { describe, expect, it } from "vitest";
import { fetchWithConcurrency, sanitizeFetchFailure } from "./ingestion";
import { ExternalFetchError, shouldRetryExternalFetch } from "./external-fetch";

describe("public fetch resilience", () => {
  it("settles a 502 failure per source and continues processing other sources", async () => {
    const processed: string[] = [];
    const results = await fetchWithConcurrency(["bad-gateway", "healthy-source", "gateway-timeout"], async source => {
      processed.push(source);
      if (source === "bad-gateway") throw new Error("HTTP 502");
      if (source === "gateway-timeout") throw new Error("HTTP 504");
      return "event-from-healthy-source";
    }, 1);

    expect(processed).toEqual(["bad-gateway", "healthy-source", "gateway-timeout"]);
    expect(results[0]).toMatchObject({ status: "rejected" });
    expect(results[1]).toEqual({ status: "fulfilled", value: "event-from-healthy-source" });
    expect(results[2]).toMatchObject({ status: "rejected" });
  });

  it("retries 429 but preserves 403/404 as explicit non-retryable failures", () => {
    expect(shouldRetryExternalFetch(new ExternalFetchError("HTTP 429", "HTTP_ERROR", 429))).toBe(true);
    expect(shouldRetryExternalFetch(new ExternalFetchError("HTTP 403", "HTTP_ERROR", 403))).toBe(false);
    expect(shouldRetryExternalFetch(new ExternalFetchError("HTTP 404", "HTTP_ERROR", 404))).toBe(false);
    expect(sanitizeFetchFailure(new ExternalFetchError("Fonte externa respondeu HTTP 403", "HTTP_ERROR", 403))).toMatchObject({ status: 403, httpStatus: 403, errorCode: "HTTP_ERROR", retryable: false });
    expect(sanitizeFetchFailure(new ExternalFetchError("Fonte externa respondeu HTTP 404", "HTTP_ERROR", 404))).toMatchObject({ status: 404, httpStatus: 404, errorCode: "HTTP_ERROR", retryable: false });
  });
});
