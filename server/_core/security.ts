import type { NextFunction, Request, RequestHandler, Response } from "express";
import { randomBytes } from "node:crypto";
import { claimRateLimitRequest } from "../db";
import { isAllowedConfiguredOrigin, resolvePublicOrigins } from "../public-origin";

const LOCAL_ORIGINS = new Set([
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://[::1]:3000",
]);

export interface RateLimitOptions {
  windowMs: number;
  max: number | ((req: Request) => number);
  name?: string;
  failClosed?: boolean;
}

type LocalRateLimitBucket = { requestCount: number; resetAt: number };
const localRateLimitBuckets = new Map<string, LocalRateLimitBucket>();

function allowsLocalRateLimitFallback() {
  return process.env.NODE_ENV === "development";
}

function claimLocalRateLimitRequest(key: string, windowMs: number) {
  const now = Date.now();
  const existing = localRateLimitBuckets.get(key);
  const bucket = !existing || existing.resetAt <= now
    ? { requestCount: 1, resetAt: now + windowMs }
    : { requestCount: existing.requestCount + 1, resetAt: existing.resetAt };
  localRateLimitBuckets.set(key, bucket);
  if (localRateLimitBuckets.size > 2048) {
    localRateLimitBuckets.forEach((value, bucketKey) => {
      if (value.resetAt <= now) localRateLimitBuckets.delete(bucketKey);
    });
  }
  return { requestCount: bucket.requestCount, resetAt: new Date(bucket.resetAt) };
}

export function createRateLimit(options: RateLimitOptions): RequestHandler {
  const name = options.name ?? "api";

  return async (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${name}:${req.ip || "unknown"}`;
    const max = typeof options.max === "function" ? options.max(req) : options.max;
    let bucket;
    try {
      bucket = await claimRateLimitRequest({ key, windowMs: options.windowMs });
    } catch (error) {
      if (options.failClosed && allowsLocalRateLimitFallback()) {
        console.warn(`[RateLimit:${name}] using development in-memory fallback after persistence failure`);
        bucket = claimLocalRateLimitRequest(key, options.windowMs);
      } else if (options.failClosed) {
        res.status(503).json({ error: "rate_limit_unavailable" });
        return;
      } else {
        console.warn(`[RateLimit:${name}] persistence unavailable`, error instanceof Error ? error.message : "unknown error");
        next();
        return;
      }
    }
    if (!bucket) {
      if (options.failClosed && allowsLocalRateLimitFallback()) {
        console.warn(`[RateLimit:${name}] using development in-memory fallback while persistence is unavailable`);
        bucket = claimLocalRateLimitRequest(key, options.windowMs);
      } else if (options.failClosed) {
        res.status(503).json({ error: "rate_limit_unavailable" });
        return;
      } else {
        next();
        return;
      }
    }
    const resetAt = new Date(bucket.resetAt).getTime();

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - bucket.requestCount)));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(resetAt / 1000)));

    if (bucket.requestCount > max) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
      res.status(429).json({ error: "too_many_requests" });
      return;
    }

    next();
  };
}

function getAllowedOrigins(): Set<string> {
  const configured = (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map(origin => origin.trim())
    .filter(origin => isAllowedConfiguredOrigin(origin));
  const publicOrigins = resolvePublicOrigins();
  return new Set([
    ...Array.from(LOCAL_ORIGINS),
    ...configured,
    ...(publicOrigins.canonicalOrigin ? [publicOrigins.canonicalOrigin] : []),
    ...(publicOrigins.deploymentOrigin ? [publicOrigins.deploymentOrigin] : []),
  ]);
}

export function createStrictCors(): RequestHandler {
  const allowedOrigins = getAllowedOrigins();

  return (req, res, next) => {
    const origin = req.headers.origin;
    const forwardedOrigin = getForwardedOrigin(req);
    const isSameSiteOrigin = forwardedOrigin === origin;
    if (typeof origin === "string" && (allowedOrigins.has(origin) || isSameSiteOrigin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
      res.setHeader("Vary", "Origin");
    } else if (typeof origin === "string") {
      if (req.method === "OPTIONS") {
        res.status(403).json({ error: "origin_not_allowed" });
        return;
      }
      res.status(403).json({ error: "origin_not_allowed" });
      return;
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  };
}

export function applySecurityHeaders(req: Request, res: Response): void {
  const isProduction = process.env.NODE_ENV === "production";
  const isSecure = req.protocol === "https" || req.headers["x-forwarded-proto"] === "https";
  const analyticsOrigin = getOrigin(process.env.VITE_ANALYTICS_ENDPOINT);
  const mapsProxyOrigin = getOrigin(process.env.VITE_FRONTEND_FORGE_API_URL);
  const connectSources = ["'self'", "https://maps.googleapis.com", "https://maps.gstatic.com"];
  const imageSources = ["'self'", "data:", "blob:", "https://*.cdninstagram.com", "https://*.fbcdn.net", "https://images.unsplash.com", "https://santosconventioncenter.com.br", "https://turismosantos.com.br", "https://cdn.articket.com.br", "https://kraken.ingresse.com", "https://images.sympla.com.br", "https://gandaya-prod.s3.us-east-2.amazonaws.com", "https://images.ticket360.com.br", "https://a.tile.openstreetmap.org", "https://b.tile.openstreetmap.org", "https://c.tile.openstreetmap.org"];
  if (analyticsOrigin) connectSources.push(analyticsOrigin);
  if (mapsProxyOrigin) connectSources.push(mapsProxyOrigin);
  for (const origin of getConfiguredOrigins(process.env.CSP_IMAGE_ORIGINS)) imageSources.push(origin);

  const cspNonce = randomBytes(16).toString("base64");
  if (!res.locals) res.locals = {};
  res.locals.cspNonce = cspNonce;
  const policy = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    `script-src 'self' 'nonce-${cspNonce}' blob: https://maps.googleapis.com https://maps.gstatic.com${mapsProxyOrigin ? ` ${mapsProxyOrigin}` : ""}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    `img-src ${imageSources.join(" ")}`,
    `connect-src ${connectSources.join(" ")}`,
  ].join("; ");

  res.setHeader(isProduction ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only", policy);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(self), camera=(), microphone=()",);
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  if (isProduction && isSecure) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
}

function getForwardedOrigin(req: Request): string | null {
  const forwardedHost = firstForwardedValue(req.headers["x-forwarded-host"]);
  const host = forwardedHost || (typeof req.headers.host === "string" ? req.headers.host : "");
  if (!host) return null;
  const forwardedProto = firstForwardedValue(req.headers["x-forwarded-proto"]);
  const protocol = forwardedProto === "http" || forwardedProto === "https"
    ? forwardedProto
    : req.protocol === "http" || req.protocol === "https"
      ? req.protocol
      : null;
  if (!protocol) return null;
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return null;
  }
}

function firstForwardedValue(value: string | string[] | undefined): string | null {
  const candidate = Array.isArray(value) ? value[0] : value;
  return typeof candidate === "string" ? candidate.split(",", 1)[0]?.trim() || null : null;
}

function getOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin;
  } catch {
    return null;
  }
}

function getConfiguredOrigins(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(",").map(item => getOrigin(item.trim())).filter((origin): origin is string => Boolean(origin));
}

export function redactError(error: unknown): { name: string; code: string } {
  const name = error instanceof Error && error.name ? error.name : "Error";
  return { name: name.slice(0, 80), code: "internal_error" };
}

export function safeErrorResponse(res: Response, status = 500): void {
  res.status(status).json({ error: "internal_error" });
}
