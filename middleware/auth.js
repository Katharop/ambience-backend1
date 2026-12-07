// ─────────────────────────────────────────────────────────────────────────────
// middleware/auth.js
//
// AMBIENCE — Enterprise Authentication Middleware (v4.0 — Fort Knox Edition)
//
// Security layers:
//   • JWT verification with algorithm pinning (HS256 only)
//   • Token version check (emergency mass-revocation support)
//   • Password change detection (tokens issued before password change = invalid)
//   • requireAdmin — verifies role in the DATABASE, not just the JWT claim
//   • httpOnly cookie management for refresh tokens
//   • Guest session detection and restriction
//
// Access Token: Read from Authorization: Bearer header (stored in JS memory)
// Refresh Token: Read from httpOnly cookie (set by login/register endpoints)
// ─────────────────────────────────────────────────────────────────────────────

const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../models/User");

// ═══════════════════════════════════════════════════════════════════════════════
// COOKIE CONFIGURATION
//
// Access token:  Sent via Authorization header (in-memory on frontend)
// Refresh token: httpOnly cookie — inaccessible to JavaScript
//
// SameSite=None + Secure=true required for cross-origin cookies
// (frontend on Netlify/Vercel, backend on Render = different domains)
// ═══════════════════════════════════════════════════════════════════════════════

const getCookieOptions = () => {
  // Supports SameSite=Strict for custom single-domain deployments,
  // or SameSite=None for cross-site (e.g. Vercel frontend + Render backend)
  const sameSiteSetting = process.env.COOKIE_SAMESITE || (process.env.NODE_ENV === "production" ? "none" : "lax");
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production" || sameSiteSetting === "none",
    sameSite: sameSiteSetting,
  };
};

const REFRESH_COOKIE_NAME = "ambience_refresh";

/**
 * Set the refresh token as an httpOnly cookie.
 */
const setRefreshCookie = (res, token) => {
  res.cookie(REFRESH_COOKIE_NAME, token, {
    ...getCookieOptions(),
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days — matches refresh token expiry
    path: "/api/auth",                  // Only sent to auth endpoints
  });
};

/**
 * Clear authentication cookies.
 */
const clearAuthCookies = (res) => {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    ...getCookieOptions(),
    path: "/api/auth",
  });
};

const buildGuestPrincipal = (decoded) => ({
  _id: decoded.id,
  userId: decoded.id,
  email: decoded.email,
  name: "Guest Explorer",
  role: "guest",
  isGuest: true,
  initial: "G",
  displayName: "Guest Explorer",
});

/**
 * Shared token revocation check for both protect() and optionalAuth():
 * rejects tokens issued before passwordChangedAt or carrying a stale tokenVersion.
 */
const verifyUserTokenSecurity = (decoded, user) => {
  if (!user) {
    return {
      ok: false,
      status: 401,
      error: "Not authorized — user account no longer exists.",
      code: "AUTH_USER_NOT_FOUND",
    };
  }

  if (user.passwordChangedAt) {
    const changedTimestamp = Math.floor(user.passwordChangedAt.getTime() / 1000);
    if (decoded.iat && decoded.iat < changedTimestamp) {
      return {
        ok: false,
        status: 401,
        error: "Password was recently changed. Please sign in again.",
        code: "AUTH_PASSWORD_CHANGED",
      };
    }
  }

  if (
    typeof decoded.tokenVersion === "number" &&
    typeof user.tokenVersion === "number" &&
    decoded.tokenVersion !== user.tokenVersion
  ) {
    return {
      ok: false,
      status: 401,
      error: "Session has been invalidated. Please sign in again.",
      code: "AUTH_TOKEN_REVOKED",
    };
  }

  return { ok: true };
};

// ═══════════════════════════════════════════════════════════════════════════════
// MIDDLEWARE: protect
//
// Verifies JWT from the Authorization: Bearer <token> header.
// Attaches the full user document (sans password) to req.user.
// Checks token version and password change timestamp.
// ═══════════════════════════════════════════════════════════════════════════════
const protect = async (req, res, next) => {
  let token = null;

  // ── Extract token from Authorization header ─────────────────────────────
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7);
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      error: "Not authorized — no authentication token provided.",
      code: "AUTH_NO_TOKEN",
    });
  }

  // ── Validate JWT_SECRET ─────────────────────────────────────────────────
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    console.error("[Auth] CRITICAL: JWT_SECRET is not configured");
    return res.status(500).json({
      success: false,
      error: "Server configuration error.",
      code: "AUTH_CONFIG_ERROR",
    });
  }

  // ── Verify token (algorithm-pinned, issuer-verified) ────────────────────
  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret, {
      algorithms: ["HS256"],
      issuer: "ambience",
      audience: "ambience-client",
    });
  } catch (err) {
    // JWT verification errors → 401 (token is genuinely invalid/expired)
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error: "Session expired. Please sign in again.",
        code: "AUTH_TOKEN_EXPIRED",
        expiredAt: err.expiredAt,
      });
    }

    if (err.name === "JsonWebTokenError") {
      return res.status(401).json({
        success: false,
        error: "Not authorized — invalid authentication token.",
        code: "AUTH_TOKEN_INVALID",
      });
    }

    if (err.name === "NotBeforeError") {
      return res.status(401).json({
        success: false,
        error: "Token not yet active. Please try again shortly.",
        code: "AUTH_TOKEN_NOT_ACTIVE",
      });
    }

    console.error("[Auth] Unexpected JWT verification error:", err.message);
    return res.status(401).json({
      success: false,
      error: "Authentication failed. Please sign in again.",
      code: "AUTH_UNKNOWN_ERROR",
    });
  }

  // ── Guest token handling ──────────────────────────────────────────────
  if (decoded.isGuest || decoded.role === "guest") {
    req.user = buildGuestPrincipal(decoded);
    req.isGuest = true;
    return next();
  }

  // ── Fetch full user from database (exclude password) ──────────────────
  // CRITICAL: DB errors during cold-start must return 503 (NOT 401).
  // Returning 401 here would cause the frontend to clear localStorage
  // and log the user out, even though their token is perfectly valid.
  let user;
  try {
    user = await User.findById(decoded.id).select("-password");
  } catch (dbErr) {
    console.error("[Auth] Database error during user lookup (cold-start?):", dbErr.message);
    return res.status(503).json({
      success: false,
      error: "Service temporarily unavailable. Please try again in a moment.",
      code: "AUTH_DB_UNAVAILABLE",
    });
  }

  const securityCheck = verifyUserTokenSecurity(decoded, user);
  if (!securityCheck.ok) {
    return res.status(securityCheck.status).json({
      success: false,
      error: securityCheck.error,
      code: securityCheck.code,
    });
  }

  // ── Attach user to request ────────────────────────────────────────────
  req.user = user;
  req.isGuest = false;
  next();
};

// ═══════════════════════════════════════════════════════════════════════════════
// MIDDLEWARE: optionalAuth
//
// Same as protect, but does NOT block unauthenticated requests.
// Enforces passwordChangedAt & tokenVersion checks whenever a customer token
// is supplied so revoked tokens never receive customer identity or orders.
// ═══════════════════════════════════════════════════════════════════════════════
const optionalAuth = async (req, res, next) => {
  req.user = undefined;
  req.isGuest = false;

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return next();
  }

  const token = authHeader.substring(7).trim();
  const jwtSecret = process.env.JWT_SECRET;
  if (!token || !jwtSecret) {
    return next();
  }

  try {
    const decoded = jwt.verify(token, jwtSecret, {
      algorithms: ["HS256"],
      issuer: "ambience",
      audience: "ambience-client",
    });

    if (decoded.isGuest || decoded.role === "guest") {
      req.user = buildGuestPrincipal(decoded);
      req.isGuest = true;
      return next();
    }

    const user = await User.findById(decoded.id).select("-password");
    const securityCheck = verifyUserTokenSecurity(decoded, user);
    if (!securityCheck.ok) {
      req.user = undefined;
      req.isGuest = false;
      return next();
    }

    req.user = user;
    req.isGuest = false;
  } catch (_err) {
    // Token invalid, expired, revoked, or DB error — never attach stale customer identity
    req.user = undefined;
    req.isGuest = false;
  }

  next();
};

// ═══════════════════════════════════════════════════════════════════════════════
// MIDDLEWARE: requireAdmin
//
// ENTERPRISE ADMIN GUARD — Checks the user's role in the DATABASE.
//
// Unlike restrictTo("admin") which only checks the JWT claim, this middleware
// performs a LIVE database lookup to verify the user still has admin privileges.
// This prevents privilege escalation if an admin's role is revoked after
// their JWT was issued.
//
// Must be used AFTER protect middleware.
// ═══════════════════════════════════════════════════════════════════════════════
const requireAdmin = async (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      error: "Not authorized — authentication required.",
      code: "AUTH_REQUIRED",
    });
  }

  if (req.isGuest) {
    return res.status(403).json({
      success: false,
      error: "This feature is not available in guest mode.",
      code: "AUTH_GUEST_RESTRICTED",
    });
  }

  try {
    // CRITICAL: Query the database for the CURRENT role, not the JWT claim
    const dbUser = await User.findById(req.user._id).select("role");

    if (!dbUser || dbUser.role !== "admin") {
      console.warn(
        `[SECURITY] ⚠️  Admin access DENIED for ${req.user.email} ` +
        `(DB role: ${dbUser?.role || "unknown"}) — ${req.method} ${req.originalUrl}`
      );
      return res.status(403).json({
        success: false,
        error: "You do not have admin permissions.",
        code: "AUTH_INSUFFICIENT_ROLE",
      });
    }

    next();
  } catch (err) {
    console.error("[Auth] requireAdmin DB check failed:", err.message);
    return res.status(500).json({
      success: false,
      error: "Authorization check failed. Please try again.",
      code: "AUTH_CHECK_ERROR",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// MIDDLEWARE: restrictTo
//
// Role-based access control — checks the JWT claim (faster, less secure).
// For admin routes, prefer requireAdmin (DB-verified) instead.
// Must be used AFTER protect middleware.
// ═══════════════════════════════════════════════════════════════════════════════
const restrictTo = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: "Not authorized — authentication required.",
        code: "AUTH_REQUIRED",
      });
    }

    if (req.isGuest) {
      return res.status(403).json({
        success: false,
        error: "This feature is not available in guest mode. Please create an account.",
        code: "AUTH_GUEST_RESTRICTED",
      });
    }

    const userRole = req.user.role || "customer";
    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        success: false,
        error: "You do not have permission to access this resource.",
        code: "AUTH_INSUFFICIENT_ROLE",
      });
    }

    next();
  };
};

// ═══════════════════════════════════════════════════════════════════════════════
// MIDDLEWARE: requireVerifiedUser
//
// Blocks unverified users and guests from accessing protected resources.
// Must be used AFTER protect middleware.
// ═══════════════════════════════════════════════════════════════════════════════
const requireVerifiedUser = (req, res, next) => {
  if (req.isGuest) {
    return res.status(403).json({
      success: false,
      error: "Please create an account to access this feature.",
      code: "AUTH_GUEST_RESTRICTED",
    });
  }

  if (!req.user || !req.user.isVerified) {
    return res.status(403).json({
      success: false,
      error: "Please verify your email address to access this feature.",
      code: "AUTH_EMAIL_NOT_VERIFIED",
    });
  }

  next();
};

// ═══════════════════════════════════════════════════════════════════════════════
// MIDDLEWARE: requireRegisteredUser
//
// Rejects guest sessions (or identities lacking a valid DB ObjectId) on routes
// requiring a registered MongoDB account. Must be used AFTER `protect`.
// ═══════════════════════════════════════════════════════════════════════════════
const requireRegisteredUser = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      error: "Not authorized — authentication required.",
      code: "AUTH_REQUIRED",
    });
  }

  if (
    req.isGuest ||
    req.user.isGuest === true ||
    req.user.role === "guest" ||
    !req.user._id ||
    !mongoose.Types.ObjectId.isValid(req.user._id)
  ) {
    return res.status(403).json({
      success: false,
      error: "Please sign in with a registered account to access this feature.",
      code: "AUTH_GUEST_RESTRICTED",
    });
  }

  next();
};

module.exports = {
  protect,
  optionalAuth,
  restrictTo,
  requireAdmin,
  requireVerifiedUser,
  requireRegisteredUser,
  setRefreshCookie,
  clearAuthCookies,
  getCookieOptions,
  REFRESH_COOKIE_NAME,
};
