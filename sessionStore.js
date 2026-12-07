// ─────────────────────────────────────────────────────────────────────────────
// sessionStore.js
//
// AMBIENCE — In-Memory Session Store (OTP + Login Lockout)
//
// Lightweight in-memory store for ephemeral auth data:
//   • OTP codes (20-minute TTL, auto-cleanup)
//   • Login attempt tracking (15-minute lockout window)
//
// This replaces the old flat-file JSON store. All data is ephemeral and
// lives only in server memory. A server restart clears all OTPs and
// lockouts (which is acceptable for these short-lived items).
//
// For production at scale, replace with Redis.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require("crypto");

// ── OTP Store ───────────────────────────────────────────────────────────────
// Key: "email:type" → { otp, expiresAt, attempts }
const otpStore = new Map();

const OTP_TTL_MS = 5 * 60 * 1000;       // 5 minutes (enterprise standard)
const OTP_MAX_ATTEMPTS = 3;              // Block after 3 failed attempts

/**
 * Store an OTP for a given email and type.
 * Overwrites any existing OTP for the same email+type.
 */
const storeOTP = (identifier, otp, type = "register") => {
  const key = `${identifier.toLowerCase()}:${type}`;
  otpStore.set(key, {
    otp,
    expiresAt: Date.now() + OTP_TTL_MS,
    attempts: 0,
  });
};

/**
 * Verify an OTP. Returns { valid: true } or { valid: false, error: string }.
 * Automatically clears the OTP on success or max attempts.
 */
const verifyOTP = (identifier, otp, type = "register") => {
  const key = `${identifier.toLowerCase()}:${type}`;
  const entry = otpStore.get(key);

  if (!entry) {
    return {
      valid: false,
      error: "No verification code found. Please request a new one.",
    };
  }

  if (Date.now() > entry.expiresAt) {
    otpStore.delete(key);
    return {
      valid: false,
      error: "Verification code expired. Please request a new one.",
    };
  }

  entry.attempts += 1;

  if (entry.attempts > OTP_MAX_ATTEMPTS) {
    otpStore.delete(key);
    return {
      valid: false,
      error: "Too many incorrect attempts. Please request a new code.",
    };
  }

  // Timing-safe comparison to prevent timing attacks
  const storedBuffer = Buffer.from(entry.otp, "utf8");
  const inputBuffer  = Buffer.from(String(otp).padEnd(storedBuffer.length), "utf8");
  const isMatch = storedBuffer.length === inputBuffer.length &&
                  crypto.timingSafeEqual(storedBuffer, inputBuffer);

  if (!isMatch) {
    return {
      valid: false,
      error: `Incorrect code. ${OTP_MAX_ATTEMPTS - entry.attempts} attempt${OTP_MAX_ATTEMPTS - entry.attempts !== 1 ? "s" : ""} remaining.`,
    };
  }

  // Success — clear the OTP
  otpStore.delete(key);
  return { valid: true };
};

/**
 * Clear any stored OTP for the given email (all types).
 */
const clearOTP = (identifier) => {
  const prefix = identifier.toLowerCase();
  for (const key of otpStore.keys()) {
    if (key.startsWith(prefix)) {
      otpStore.delete(key);
    }
  }
};

// ── Single-Use Password Reset Authorization Store ───────────────────────────
// Issued after reset OTP verification so the user can submit Step 3 (new password)
// without keeping the OTP unconsumed across steps.
const resetTokenStore = new Map();

const RESET_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESET_TOKEN_MAX_ATTEMPTS = 3;

/**
 * Store a single-use cryptographic reset token bound to the verified identifier.
 */
const storeResetToken = (identifier, token) => {
  const key = String(identifier).toLowerCase();
  resetTokenStore.set(key, {
    token,
    expiresAt: Date.now() + RESET_TOKEN_TTL_MS,
    attempts: 0,
  });
};

/**
 * Verify and consume a single-use reset token.
 */
const verifyResetToken = (identifier, token) => {
  if (!identifier || typeof token !== "string" || !token.trim()) {
    return {
      valid: false,
      error: "Reset authorization expired. Please request a new code.",
    };
  }

  const key = String(identifier).toLowerCase();
  const entry = resetTokenStore.get(key);

  if (!entry) {
    return {
      valid: false,
      error: "Reset session expired or already used. Please request a new code.",
    };
  }

  if (Date.now() > entry.expiresAt) {
    resetTokenStore.delete(key);
    return {
      valid: false,
      error: "Reset session expired. Please request a new code.",
    };
  }

  entry.attempts += 1;
  const candidate = token.trim();
  const storedBuffer = Buffer.from(entry.token, "utf8");
  const inputBuffer = Buffer.from(candidate.padEnd(storedBuffer.length), "utf8");
  const isMatch =
    candidate.length === entry.token.length &&
    storedBuffer.length === inputBuffer.length &&
    crypto.timingSafeEqual(storedBuffer, inputBuffer);

  if (!isMatch) {
    if (entry.attempts >= RESET_TOKEN_MAX_ATTEMPTS) {
      resetTokenStore.delete(key);
    }
    return {
      valid: false,
      error: "Invalid reset session. Please verify your code again.",
    };
  }

  // Single-use: consume immediately upon verification
  resetTokenStore.delete(key);
  return { valid: true };
};

/**
 * Clear any pending reset token for the identifier.
 */
const clearResetToken = (identifier) => {
  if (!identifier) return;
  resetTokenStore.delete(String(identifier).toLowerCase());
};

// ── Login Attempt Tracking ──────────────────────────────────────────────────
// Key: email → { attempts, firstAttemptAt, lockedUntil }
const loginAttempts = new Map();

const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Check if an account is currently locked.
 * Returns { locked: boolean, remainingSeconds?: number }
 */
const isAccountLocked = (identifier) => {
  const key = identifier.toLowerCase();
  const entry = loginAttempts.get(key);

  if (!entry || !entry.lockedUntil) {
    return { locked: false };
  }

  if (Date.now() < entry.lockedUntil) {
    return {
      locked: true,
      remainingSeconds: Math.ceil((entry.lockedUntil - Date.now()) / 1000),
    };
  }

  // Lock expired — clear it
  loginAttempts.delete(key);
  return { locked: false };
};

/**
 * Record a failed login attempt.
 * Returns { locked: boolean, remainingAttempts: number }
 */
const recordFailedLogin = (identifier) => {
  const key = identifier.toLowerCase();
  let entry = loginAttempts.get(key);

  if (!entry) {
    entry = { attempts: 0, firstAttemptAt: Date.now(), lockedUntil: null };
    loginAttempts.set(key, entry);
  }

  entry.attempts += 1;

  if (entry.attempts >= MAX_LOGIN_ATTEMPTS) {
    entry.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
    return { locked: true, remainingAttempts: 0 };
  }

  return {
    locked: false,
    remainingAttempts: MAX_LOGIN_ATTEMPTS - entry.attempts,
  };
};

/**
 * Clear login attempt tracking after a successful login.
 */
const clearLoginAttempts = (identifier) => {
  loginAttempts.delete(identifier.toLowerCase());
};

// ── Revoked Refresh Token JTIs (In-Memory Fast Path + Durable MongoDB Ledger) ─
let mongooseRef = null;
let RevokedRefreshToken = null;
try {
  mongooseRef = require("mongoose");
  RevokedRefreshToken = require("./models/RevokedRefreshToken");
} catch (_e) {}

const revokedRefreshJtis = new Map();
const DEFAULT_REFRESH_REVOKE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const resolveRefreshExpiryMs = (expUnixSec = null) =>
  typeof expUnixSec === "number" && expUnixSec > 0
    ? expUnixSec * 1000
    : Date.now() + DEFAULT_REFRESH_REVOKE_TTL_MS;

const isDurableJtiStoreActive = () =>
  Boolean(
    mongooseRef &&
      mongooseRef.connection &&
      mongooseRef.connection.readyState === 1 &&
      RevokedRefreshToken &&
      typeof RevokedRefreshToken.create === "function" &&
      typeof RevokedRefreshToken.findOne === "function" &&
      typeof RevokedRefreshToken.updateOne === "function"
  );

const isConfiguredDbUnavailable = () =>
  Boolean(
    mongooseRef &&
      mongooseRef.connection &&
      typeof mongooseRef.connection.readyState === "number" &&
      mongooseRef.connection.readyState !== 1 &&
      process.env.MONGO_URI &&
      process.env.NODE_ENV !== "test"
  );

const resolveRevokedEntry = (entry) =>
  typeof entry === "number"
    ? { expiresAt: entry, reason: "revoked" }
    : entry && typeof entry === "object"
      ? { expiresAt: entry.expiresAt || 0, reason: entry.reason || "revoked" }
      : null;

const getRevokedRefreshJtiReason = (jti) => {
  if (!jti || typeof jti !== "string") return null;
  const entry = resolveRevokedEntry(revokedRefreshJtis.get(jti));
  if (!entry || Date.now() > entry.expiresAt) return null;
  return entry.reason;
};

/**
 * Mark a refresh token JTI as revoked in process memory (fast synchronous cache).
 */
const revokeRefreshJti = (jti, expUnixSec = null, reason = "revoked") => {
  if (!jti || typeof jti !== "string") return;
  const expiresAt = resolveRefreshExpiryMs(expUnixSec);
  const prev = resolveRevokedEntry(revokedRefreshJtis.get(jti));
  const nextReason =
    reason === "logout" || reason === "password_change"
      ? reason
      : prev?.reason || reason || "revoked";
  if (revokedRefreshJtis.size >= 50000) {
    const oldestKey = revokedRefreshJtis.keys().next().value;
    revokedRefreshJtis.delete(oldestKey);
  }
  revokedRefreshJtis.set(jti, { expiresAt, reason: nextReason });
};

/**
 * Check process-local revoked refresh token JTI cache.
 */
const isRefreshJtiRevoked = (jti) => {
  if (!jti || typeof jti !== "string") return false;
  const entry = resolveRevokedEntry(revokedRefreshJtis.get(jti));
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    revokedRefreshJtis.delete(jti);
    return false;
  }
  return true;
};

/**
 * Durably persist refresh token JTI revocation in MongoDB (safe across restarts & instances).
 */
const revokeRefreshJtiDurable = async (jti, expUnixSec = null, meta = {}) => {
  if (!jti || typeof jti !== "string") return { durable: false };
  const reason = meta.reason || "logout";
  revokeRefreshJti(jti, expUnixSec, reason);

  if (!isDurableJtiStoreActive()) {
    return { durable: false };
  }

  try {
    await RevokedRefreshToken.updateOne(
      { jti },
      {
        $setOnInsert: {
          jti,
          userId: meta.userId ? String(meta.userId) : null,
          isGuest: Boolean(meta.isGuest),
          reason,
          expiresAt: new Date(resolveRefreshExpiryMs(expUnixSec)),
        },
      },
      { upsert: true }
    );
    return { durable: true };
  } catch (err) {
    if (err && (err.code === 11000 || /E11000/i.test(err.message || ""))) {
      return { durable: true };
    }
    return { durable: false, dbError: err };
  }
};

/**
 * Check both in-memory cache and durable MongoDB ledger for a revoked refresh JTI.
 */
const isRefreshJtiRevokedDurable = async (jti) => {
  if (!jti || typeof jti !== "string") return { revoked: false, reason: null };
  if (isRefreshJtiRevoked(jti)) {
    return { revoked: true, reason: getRevokedRefreshJtiReason(jti) || "revoked" };
  }

  if (isConfiguredDbUnavailable()) {
    return { revoked: false, reason: null, dbError: new Error("Database temporarily unavailable.") };
  }

  if (!isDurableJtiStoreActive()) {
    return { revoked: false, reason: null };
  }

  try {
    const existing = await RevokedRefreshToken.findOne({ jti }).select("_id expiresAt reason").lean();
    if (existing) {
      const expSec = existing.expiresAt ? Math.floor(new Date(existing.expiresAt).getTime() / 1000) : null;
      const reason = existing.reason || "revoked";
      revokeRefreshJti(jti, expSec, reason);
      return { revoked: true, reason };
    }
    return { revoked: false, reason: null };
  } catch (err) {
    return { revoked: false, reason: null, dbError: err };
  }
};

/**
 * Atomically claim a single-use refresh JTI for rotation (prevents concurrent & cross-restart replay).
 */
const claimRefreshJtiOnce = async (jti, expUnixSec = null, meta = {}) => {
  const claimReason = meta.reason || "rotated";
  if (!jti || typeof jti !== "string") {
    return { claimed: true, revoked: false, reason: null };
  }
  if (isRefreshJtiRevoked(jti)) {
    return { claimed: false, revoked: true, reason: getRevokedRefreshJtiReason(jti) || "revoked" };
  }

  if (isConfiguredDbUnavailable()) {
    return { claimed: false, revoked: false, reason: null, dbError: new Error("Database temporarily unavailable.") };
  }

  if (!isDurableJtiStoreActive()) {
    revokeRefreshJti(jti, expUnixSec, claimReason);
    return { claimed: true, revoked: false, reason: claimReason };
  }

  try {
    await RevokedRefreshToken.create({
      jti,
      userId: meta.userId ? String(meta.userId) : null,
      isGuest: Boolean(meta.isGuest),
      reason: claimReason,
      expiresAt: new Date(resolveRefreshExpiryMs(expUnixSec)),
    });
    revokeRefreshJti(jti, expUnixSec, claimReason);
    return { claimed: true, revoked: false, reason: claimReason };
  } catch (err) {
    if (err && (err.code === 11000 || /E11000/i.test(err.message || ""))) {
      let existingReason = claimReason;
      try {
        const existing = await RevokedRefreshToken.findOne({ jti }).select("reason expiresAt").lean();
        if (existing?.reason) existingReason = existing.reason;
      } catch (_lookupErr) {}
      revokeRefreshJti(jti, expUnixSec, existingReason);
      return { claimed: false, revoked: true, reason: existingReason };
    }
    return { claimed: false, revoked: false, reason: null, dbError: err };
  }
};

/**
 * Ensure durable RevokedRefreshToken unique jti & expiresAt TTL indexes exist
 * before the HTTP server begins accepting requests (fail-closed if creation fails).
 */
const ensureRevokedRefreshTokenIndexes = async () => {
  if (!RevokedRefreshToken) {
    throw new Error("RevokedRefreshToken model is unavailable during server startup.");
  }
  if (!mongooseRef || !mongooseRef.connection || mongooseRef.connection.readyState !== 1) {
    throw new Error("MongoDB connection is not ready for refresh token index initialization.");
  }
  if (!mongooseRef.connection.db) {
    // Offline unit/HTTP-sim suites mock mongoose.connect without opening a native Mongo driver Db
    return { verified: false, skippedMockConnection: true };
  }

  await RevokedRefreshToken.createIndexes();

  const indexes =
    typeof RevokedRefreshToken.listIndexes === "function"
      ? await RevokedRefreshToken.listIndexes()
      : await RevokedRefreshToken.collection.indexes();

  const hasUniqueJti =
    Array.isArray(indexes) &&
    indexes.some((idx) => idx?.key?.jti === 1 && idx.unique === true);
  const hasTtlExpiresAt =
    Array.isArray(indexes) &&
    indexes.some((idx) => idx?.key?.expiresAt === 1 && idx.expireAfterSeconds === 0);

  if (!hasUniqueJti || !hasTtlExpiresAt) {
    throw new Error(
      `Missing required RevokedRefreshToken indexes (uniqueJti=${hasUniqueJti}, ttlExpiresAt=${hasTtlExpiresAt}).`
    );
  }

  return { verified: true, indexCount: indexes.length };
};

// ── Periodic Cleanup (every 5 minutes) ──────────────────────────────────────
setInterval(() => {
  const now = Date.now();

  // Clean expired OTPs
  for (const [key, entry] of otpStore) {
    if (now > entry.expiresAt) {
      otpStore.delete(key);
    }
  }

  // Clean expired reset authorization tokens
  for (const [key, entry] of resetTokenStore) {
    if (now > entry.expiresAt) {
      resetTokenStore.delete(key);
    }
  }

  // Clean expired lockouts
  for (const [key, entry] of loginAttempts) {
    if (entry.lockedUntil && now > entry.lockedUntil) {
      loginAttempts.delete(key);
    }
  }

  // Clean expired revoked refresh JTIs
  for (const [jti, entry] of revokedRefreshJtis) {
    const parsed = resolveRevokedEntry(entry);
    if (!parsed || now > parsed.expiresAt) {
      revokedRefreshJtis.delete(jti);
    }
  }
}, 5 * 60 * 1000).unref(); // .unref() prevents this timer from keeping the process alive

module.exports = {
  storeOTP,
  verifyOTP,
  clearOTP,
  storeResetToken,
  verifyResetToken,
  clearResetToken,
  recordFailedLogin,
  isAccountLocked,
  clearLoginAttempts,
  revokeRefreshJti,
  isRefreshJtiRevoked,
  revokeRefreshJtiDurable,
  isRefreshJtiRevokedDurable,
  claimRefreshJtiOnce,
  ensureRevokedRefreshTokenIndexes,
};
