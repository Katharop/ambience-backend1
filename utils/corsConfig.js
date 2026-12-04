"use strict";

const DEFAULT_PRODUCTION_ORIGIN = "https://ambience-fronten.vercel.app";
const DEFAULT_DEV_ORIGINS = ["http://localhost:3000"];

/**
 * Normalizes a CORS origin to "<protocol>//<host>" (lowercase).
 * Rejects wildcards, opaque "null" origins, credentials, paths, queries, hashes,
 * and non-HTTP(S) schemes so only exact, canonical origins are accepted.
 */
function normalizeOrigin(origin) {
  if (typeof origin !== "string") return null;
  const trimmed = origin.trim();
  if (!trimmed || trimmed === "*" || trimmed.includes("*")) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    if (parsed.pathname && parsed.pathname !== "/") return null;
    // Preserve normalized scheme + host(:port); forbid trailing slash inconsistencies
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Builds the exact allowlist of trusted CORS origins from environment config.
 */
function buildAllowedOrigins(env = process.env) {
  const allowed = new Set();
  const isProduction = String(env.NODE_ENV || "").trim().toLowerCase() === "production";

  if (typeof env.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim()) {
    for (const entry of env.ALLOWED_ORIGINS.split(",")) {
      const normalized = normalizeOrigin(entry);
      if (normalized) allowed.add(normalized);
    }
  }

  // Default to the real production frontend origin when env var is omitted or invalid
  if (allowed.size === 0) {
    allowed.add(normalizeOrigin(DEFAULT_PRODUCTION_ORIGIN));
    if (!isProduction) {
      for (const devOrigin of DEFAULT_DEV_ORIGINS) {
        const normalized = normalizeOrigin(devOrigin);
        if (normalized) allowed.add(normalized);
      }
    }
  }

  // Merge FRONTEND_URL if set (e.g. Render environment configuration)
  if (typeof env.FRONTEND_URL === "string" && env.FRONTEND_URL.trim()) {
    const normalizedFrontend = normalizeOrigin(env.FRONTEND_URL);
    if (normalizedFrontend) allowed.add(normalizedFrontend);
  }

  return Array.from(allowed);
}

/**
 * Evaluates whether an incoming request Origin header is permitted.
 * Requests without an Origin header (curl, server-to-server, native apps) are permitted;
 * browser cross-origin requests always transmit Origin and must match the exact allowlist.
 */
function isOriginAllowed(origin, allowedOrigins = []) {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return allowedOrigins.includes(normalized);
}

/**
 * Creates a CORS `origin` callback compatible with the `cors` middleware.
 */
function createCorsOriginValidator(allowedOrigins = []) {
  return (origin, callback) => {
    if (isOriginAllowed(origin, allowedOrigins)) {
      return callback(null, true);
    }
    console.warn(`[CORS] Blocked request from unauthorized origin: ${origin}`);
    return callback(new Error("Not allowed by CORS"));
  };
}

module.exports = {
  DEFAULT_PRODUCTION_ORIGIN,
  DEFAULT_DEV_ORIGINS,
  normalizeOrigin,
  buildAllowedOrigins,
  isOriginAllowed,
  createCorsOriginValidator,
};
