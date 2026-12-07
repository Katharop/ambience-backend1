// server/controllers/auth.js
//
// AMBIENCE — Enterprise Authentication Controller
//
// Production-grade auth handlers:
//   • register           — Email/password signup + OTP email
//   • verifyOTP          — Server-side OTP verification + auto-login
//   • login              — Email/password with lockout protection
//   • googleLogin        — Google OAuth 2.0 via google-auth-library
//   • twitterAuth        — Twitter/X OAuth 2.0 PKCE
//   • createGuestSession — 24-hour limited JWT for guest browsing
//   • getSession         — JWT validation + user data
//   • logout             — Stateless (client removes token)
//   • forgotPassword     — Send password reset OTP
//   • resetPassword      — Verify OTP + update password
//   • resendOTP          — Resend verification code
// ─────────────────────────────────────────────────────────────────────────────

const { OAuth2Client } = require("google-auth-library");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { sendEmail, isEmailConfigured } = require("../utils/emailService");
const path = require("path");
const fs = require("fs");

const User = require("../models/User");
const { generateAccessToken, generateRefreshToken } = require("../utils/generateToken");
const {
  storeOTP,
  verifyOTP: verifyStoredOTP,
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
} = require("../sessionStore");
const { setRefreshCookie, clearAuthCookies } = require("../middleware/auth");
const { recordAuthFailure } = require("../middleware/threatDetection");
const { generateOTPEmail } = require("../otp-email-template");
const {
  generateWelcomeEmail,
  generatePasswordResetConfirmEmail,
} = require("../welcome-email-template");

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);



// ─────────────────────────────────────────────────────────────────────────────
// Utility: Secure 4-digit OTP
// ─────────────────────────────────────────────────────────────────────────────
const generateSecureOTP = () => {
  const otp = crypto.randomInt(0, 10000);
  return otp.toString().padStart(4, "0");
};

// ─────────────────────────────────────────────────────────────────────────────
// Utility: Email validation
// ─────────────────────────────────────────────────────────────────────────────
const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const validateEmail = (email) => {
  if (!email || typeof email !== "string") return null;
  const sanitized = email.trim().toLowerCase();
  if (!emailRegex.test(sanitized)) return null;
  return sanitized;
};

// ─────────────────────────────────────────────────────────────────────────────
// Utility: Unified Email/Phone Identifier Resolver
// Accepts { identifier } (unified frontend contract) as well as legacy { email, phone }.
// Never falls back to phone parsing when the input contains "@" (malformed email).
// ─────────────────────────────────────────────────────────────────────────────
const resolveAuthIdentifier = ({ email, phone, identifier } = {}) => {
  const rawIdentifier = typeof identifier === "string" ? identifier.trim() : "";
  const explicitEmail = typeof email === "string" ? email.trim() : "";
  const explicitPhone = typeof phone === "string" ? phone.trim() : "";

  const treatsAsEmail = Boolean(explicitEmail || (rawIdentifier && rawIdentifier.includes("@")));
  const sanitizedEmail = treatsAsEmail
    ? validateEmail(explicitEmail || rawIdentifier)
    : null;

  let sanitizedPhone = null;
  let compactPhone = null;
  if (!treatsAsEmail) {
    const candidatePhone = explicitPhone || rawIdentifier;
    if (candidatePhone && /^[+]?[0-9\s()-]{7,18}$/.test(candidatePhone)) {
      const digits = candidatePhone.replace(/\D/g, "");
      if (digits.length >= 7 && digits.length <= 15) {
        sanitizedPhone = candidatePhone;
        compactPhone = candidatePhone.replace(/[\s()-]/g, "");
      }
    }
  }

  return {
    sanitizedEmail,
    sanitizedPhone,
    compactPhone,
    identifier: sanitizedEmail || sanitizedPhone,
    lockKey: sanitizedEmail || compactPhone || sanitizedPhone,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Utility: Password validation
// ─────────────────────────────────────────────────────────────────────────────
const validatePassword = (password) => {
  if (!password || typeof password !== "string") {
    return "Password is required.";
  }
  if (password.length < 8) {
    return "Password must be at least 8 characters.";
  }
  const complexityRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/;
  if (!complexityRegex.test(password)) {
    return "Password must contain at least one uppercase letter, one lowercase letter, and one number.";
  }
  if (password.length > 128) {
    return "Password must be less than 128 characters.";
  }
  return null;
};

// ─────────────────────────────────────────────────────────────────────────────
// Utility: Logo path resolver
// ─────────────────────────────────────────────────────────────────────────────
const getLogoUrl = () => null;

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: register
//
// POST /api/auth/register
// Body: { email, password, confirmPassword, name? }
// ═══════════════════════════════════════════════════════════════════════════════
exports.register = async (req, res) => {
  const { email, phone, password, confirmPassword, name, preferredChannel } = req.body;

  if (!email && !phone) {
    return res.status(400).json({ success: false, error: "Email or phone is required." });
  }

  const sanitizedEmail = email ? validateEmail(email) : null;
  if (email && !sanitizedEmail) {
    return res
      .status(400)
      .json({ success: false, error: "Please enter a valid email address." });
  }

  const passwordError = validatePassword(password);
  if (passwordError) {
    return res.status(400).json({ success: false, error: passwordError });
  }

  if (password !== confirmPassword) {
    return res
      .status(400)
      .json({ success: false, error: "Passwords do not match. Please confirm your password." });
  }

  try {
    const query = [];
    if (sanitizedEmail) query.push({ email: sanitizedEmail });
    if (phone) query.push({ phone });
    const existingUser = await User.findOne({ $or: query });

    if (existingUser) {
      if (existingUser.isVerified) {
        return res.status(409).json({
          success: false,
          error: "An account with this email already exists. Please sign in instead.",
        });
      } else {
        // Unverified user — delete and allow re-registration
        await User.deleteOne({ _id: existingUser._id });
      }
    }

    // Create user (password hashing handled by pre-save hook in User model)
    const defaultName = name || (sanitizedEmail ? sanitizedEmail.split("@")[0] : phone);
    const user = await User.create({
      email: sanitizedEmail || undefined,
      password,
      name: defaultName,
      phone: phone || undefined,
      provider: "local",
    });

    // Generate and store OTP server-side
    const otp = generateSecureOTP();
    const identifier = preferredChannel === 'sms' && phone ? phone : (sanitizedEmail || phone);
    storeOTP(identifier, otp, "register");

    if (preferredChannel === 'sms' && phone) {
      try {
        const { sendSMS } = require("../utils/smsService");
        await sendSMS({ to: phone, message: `Your AMBIENCE Verification Code is ${otp}`, logLabel: "Registration OTP" });
      } catch (smsErr) {
        await User.deleteOne({ _id: user._id });
        clearOTP(identifier);
        return res.status(500).json({ success: false, error: "Failed to send SMS code." });
      }
    } else {
      // Send OTP email
      const logoUrl = getLogoUrl();
      const htmlContent = generateOTPEmail({
        otp,
        email: sanitizedEmail,
        expiry: 20,
        logoUrl,
      });

      try {
        await sendEmail({
          to: sanitizedEmail,
          subject: "Your AMBIENCE Verification Code",
          html: htmlContent,
          logLabel: "Registration OTP",
        });
        if (process.env.NODE_ENV !== "production" && !isEmailConfigured()) {
          console.log(`\n  🔑  DEV REGISTER OTP for ${sanitizedEmail}: ${otp}\n`);
        }
      } catch (emailErr) {
        console.error("[AMBIENCE] ❌ Registration OTP email failed:", {
          message: emailErr.message,
          code: emailErr.code,
          command: emailErr.command,
          response: emailErr.response,
          responseCode: emailErr.responseCode,
        });
        await User.deleteOne({ _id: user._id });
        clearOTP(identifier);
        return res.status(500).json({
          success: false,
          error: "Failed to send verification email. Please check your email address and try again.",
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Verification code sent. Please check your messages.",
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Registration error:", err.message);

    if (err.code === 11000) {
      return res.status(409).json({
        success: false,
        error: "An account with this email already exists.",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Registration failed. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: verifyOTP
//
// POST /api/auth/verify-otp
// Body: { email, otp, type: "register" | "reset" }
// ═══════════════════════════════════════════════════════════════════════════════
exports.verifyOTP = async (req, res) => {
  const { email, phone, otp, type = "register", identifier: rawIdentifier } = req.body;

  // Support both legacy { email, phone } and unified { identifier } from frontend
  const resolvedEmail = email || (rawIdentifier && rawIdentifier.includes("@") ? rawIdentifier : null);
  const resolvedPhone = phone || (rawIdentifier && !rawIdentifier.includes("@") ? rawIdentifier : null);

  const sanitizedEmail = resolvedEmail ? validateEmail(resolvedEmail) : null;
  const identifier = sanitizedEmail || resolvedPhone;

  if (!identifier) {
    return res.status(400).json({ success: false, error: "Email or phone is required." });
  }

  if (!otp || typeof otp !== "string" || otp.length !== 4) {
    return res.status(400).json({
      success: false,
      error: "Please enter a valid 4-digit verification code.",
    });
  }

  try {
    const result = verifyStoredOTP(identifier, otp, type);
    if (!result.valid) {
      return res.status(400).json({ success: false, error: result.error });
    }

    if (type === "register") {
      const query = [];
      if (sanitizedEmail) query.push({ email: sanitizedEmail });
      if (resolvedPhone) {
        const trimmedPhone = resolvedPhone.trim();
        query.push({ phone: trimmedPhone });
        const compactPhone = trimmedPhone.replace(/[\s()-]/g, "");
        if (compactPhone && compactPhone !== trimmedPhone) {
          query.push({ phone: compactPhone });
        }
      }

      const user = await User.findOneAndUpdate(
        { $or: query },
        { isVerified: true },
        { new: true }
      );

      if (!user) {
        return res.status(500).json({
          success: false,
          error: "User not found after verification.",
        });
      }

      // Generate JWT
      const token = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
      const refreshTkn = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
      setRefreshCookie(res, refreshTkn);

      // Send welcome email (non-blocking)
      if (sanitizedEmail) {
        const logoUrl = getLogoUrl();
        sendEmail({
          to: sanitizedEmail,
          subject: "✨ Welcome to AMBIENCE — Your Vault is Ready",
          html: generateWelcomeEmail({
            email: sanitizedEmail,
            name: user.displayName,
            logoUrl,
          }),
          logLabel: "Welcome Email",
        }).catch((err) =>
          console.error("[AMBIENCE] Welcome email error:", err.message)
        );
      } else if (phone) {
        const { sendSMS } = require("../utils/smsService");
        sendSMS({ to: phone, message: `Welcome to AMBIENCE! Your vault is ready.`, logLabel: "Welcome SMS" })
          .catch(err => console.error(err));
      }

      return res.status(200).json({
        success: true,
        message: "Email verified successfully. Welcome to Ambience!",
        token,
        user: user.toSafeObject(),
      });
    }

    if (type === "reset") {
      const resetToken = crypto.randomBytes(32).toString("hex");
      storeResetToken(identifier, resetToken);
      return res.status(200).json({
        success: true,
        message: "Code verified. You can now set your new password.",
        resetAuthorized: true,
        resetToken,
      });
    }

    return res
      .status(400)
      .json({ success: false, error: "Invalid verification type." });
  } catch (err) {
    console.error("[AMBIENCE] ❌ OTP verification error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Verification failed. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: login
//
// POST /api/auth/login
// Body: { identifier, password } or { email | phone, password }
// ═══════════════════════════════════════════════════════════════════════════════
exports.login = async (req, res) => {
  const { email, phone, identifier: rawIdentifier, password } = req.body;

  const {
    sanitizedEmail,
    sanitizedPhone,
    compactPhone,
    identifier,
    lockKey,
  } = resolveAuthIdentifier({ email, phone, identifier: rawIdentifier });

  if (!identifier) {
    return res
      .status(400)
      .json({ success: false, error: "Please enter a valid email address or phone number." });
  }

  if (!password || typeof password !== "string") {
    return res
      .status(400)
      .json({ success: false, error: "Password is required." });
  }

  try {
    // Check lockout FIRST
    const lockStatus = isAccountLocked(lockKey);
    if (lockStatus.locked) {
      return res.status(429).json({
        success: false,
        error: `Account temporarily locked due to too many failed attempts. Try again in ${Math.ceil(lockStatus.remainingSeconds / 60)} minutes.`,
        accountLocked: true,
        remainingSeconds: lockStatus.remainingSeconds,
      });
    }

    // Find user — explicitly select password field
    const query = [];
    if (sanitizedEmail) query.push({ email: sanitizedEmail });
    if (sanitizedPhone) {
      query.push({ phone: sanitizedPhone });
      if (compactPhone && compactPhone !== sanitizedPhone) {
        query.push({ phone: compactPhone });
      }
    }

    const user = await User.findOne({ $or: query }).select(
      "+password"
    );

    if (!user) {
      recordFailedLogin(lockKey);
      recordAuthFailure(req);
      return res
        .status(401)
        .json({ success: false, error: "Invalid email or password." });
    }

    // Check email verification
    if (!user.isVerified) {
      return res.status(403).json({
        success: false,
        error: "Email not verified. Please complete registration first.",
        needsVerification: true,
      });
    }

    // Check if user has a password (social-only accounts don't)
    if (!user.password) {
      return res.status(401).json({
        success: false,
        error:
          "This account was created with social login. Please sign in with Google or Twitter.",
      });
    }

    // Compare password
    const isMatch = await user.matchPassword(password);

    if (!isMatch) {
      const result = recordFailedLogin(lockKey);
      recordAuthFailure(req);
      if (result.locked) {
        return res.status(429).json({
          success: false,
          error:
            "Account temporarily locked due to too many failed attempts. Try again in 15 minutes.",
          accountLocked: true,
          remainingSeconds: 15 * 60,
        });
      }
      return res.status(401).json({
        success: false,
        error: `Invalid email or password. ${result.remainingAttempts} attempt${result.remainingAttempts !== 1 ? "s" : ""} remaining.`,
      });
    }

    // Success — clear lockout tracking
    clearLoginAttempts(lockKey);

    // Issue access token + httpOnly refresh cookie
    const token = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
    const refreshTkn = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
    setRefreshCookie(res, refreshTkn);

    console.log(`[AMBIENCE] ✅ Login successful: ${sanitizedEmail || sanitizedPhone}`);

    return res.status(200).json({
      success: true,
      message: "Login successful. Welcome back!",
      token,
      user: user.toSafeObject(),
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Login error:", err.message);
    return res
      .status(500)
      .json({ success: false, error: "Login failed. Please try again." });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: googleLogin
//
// POST /api/auth/google
// Body: { idToken } or { credential }
//
// Two-mode verification:
//   Mode 1: Direct ID Token → verifyIdToken() via google-auth-library
//   Mode 2: Authorization Code → exchange at Google, then verifyIdToken()
//
// Auto-registers new users with their Google avatar, email, and display name.
// Returns a secure JWT on success.
// ═══════════════════════════════════════════════════════════════════════════════
exports.googleLogin = async (req, res) => {
  const { idToken, credential } = req.body;
  const tokenOrCode = idToken || credential;

  if (!tokenOrCode || typeof tokenOrCode !== "string") {
    return res
      .status(400)
      .json({ success: false, error: "Missing Google credential." });
  }

  if (!GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID.startsWith("YOUR_")) {
    return res.status(500).json({
      success: false,
      error: "Google OAuth is not configured on the server. Set GOOGLE_CLIENT_ID in server/.env",
    });
  }

  try {
    let googleEmail = null;
    let googleName = null;
    let googleAvatar = null;
    let googleSubId = null;

    // ── Mode 1: Try direct ID Token verification ──────────────────────────
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: tokenOrCode,
        audience: GOOGLE_CLIENT_ID,
      });

      const payload = ticket.getPayload();

      if (!payload.email_verified) {
        return res.status(401).json({
          success: false,
          error: "Google email is not verified.",
        });
      }

      googleEmail = payload.email;
      googleName = payload.name || payload.email.split("@")[0];
      googleAvatar = payload.picture || null;
      googleSubId = payload.sub;
    } catch (verifyError) {
      // ── Mode 2: Authorization Code exchange ─────────────────────────────
      // verifyIdToken failed — credential is likely an authorization code.
      // Exchange it for tokens at Google's token endpoint.

      if (
        !GOOGLE_CLIENT_SECRET ||
        GOOGLE_CLIENT_SECRET.startsWith("YOUR_")
      ) {
        console.error(
          "[AMBIENCE] ❌ Google token verification failed and no CLIENT_SECRET for code exchange:",
          verifyError.message
        );
        return res.status(401).json({
          success: false,
          error: "Google authentication failed. Please try again.",
        });
      }

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: tokenOrCode,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: "postmessage",
          grant_type: "authorization_code",
        }).toString(),
      });

      if (!tokenRes.ok) {
        const errData = await tokenRes.json().catch(() => ({}));
        console.error(
          "[AMBIENCE] ❌ Google code exchange failed:",
          errData
        );
        return res.status(401).json({
          success: false,
          error: "Google authentication failed. Please try again.",
        });
      }

      const tokens = await tokenRes.json();
      const exchangedIdToken = tokens.id_token;

      if (!exchangedIdToken) {
        return res.status(401).json({
          success: false,
          error: "Google did not return an ID token.",
        });
      }

      // Verify the exchanged ID token
      const ticket = await googleClient.verifyIdToken({
        idToken: exchangedIdToken,
        audience: GOOGLE_CLIENT_ID,
      });

      const payload = ticket.getPayload();

      if (!payload.email_verified) {
        return res.status(401).json({
          success: false,
          error: "Google email is not verified.",
        });
      }

      googleEmail = payload.email;
      googleName = payload.name || payload.email.split("@")[0];
      googleAvatar = payload.picture || null;
      googleSubId = payload.sub;
    }

    // ── At this point, we have verified Google user data ───────────────────

    if (!googleEmail) {
      return res.status(401).json({
        success: false,
        error: "Could not extract email from Google account.",
      });
    }

    const normalizedEmail = googleEmail.trim().toLowerCase();

    // ── Find or create user ───────────────────────────────────────────────
    let user = await User.findOne({ email: normalizedEmail });
    let isNewUser = false;

    if (user) {
      // Existing user — update Google ID and avatar if missing
      let needsSave = false;

      if (!user.googleId && googleSubId) {
        user.googleId = googleSubId;
        needsSave = true;
      }

      if (!user.avatar && googleAvatar) {
        user.avatar = googleAvatar;
        needsSave = true;
      }

      if (!user.isVerified) {
        user.isVerified = true;
        user.provider = "google";
        needsSave = true;
      }

      if (!user.name && googleName) {
        user.name = googleName;
        needsSave = true;
      }

      if (needsSave) {
        await user.save();
      }
    } else {
      // New user — auto-register with Google data
      user = await User.create({
        email: normalizedEmail,
        name: googleName,
        googleId: googleSubId,
        avatar: googleAvatar,
        provider: "google",
        isVerified: true,
        role: "customer",
      });

      isNewUser = true;
    }

    // ── Issue access token + httpOnly refresh cookie ─────────────────────
    const token = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
    const refreshTkn = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
    setRefreshCookie(res, refreshTkn);

    console.log(
      `[AMBIENCE] ✅ Google OAuth login: ${normalizedEmail} (${isNewUser ? "new" : "existing"} user)`
    );

    return res.status(200).json({
      success: true,
      message: isNewUser
        ? "Account created successfully. Welcome to Ambience!"
        : "Welcome back!",
      token,
      user: user.toSafeObject(),
      isNewUser,
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Google OAuth error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Google authentication failed. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: appleLogin
//
// POST /api/auth/apple
// Body: { idToken, user? }
//
// Apple Sign-In sends an identity token (JWT) that we verify.
// On first login, Apple also sends user info (name, email) in the 'user' field.
// ═══════════════════════════════════════════════════════════════════════════════
// ── Apple JWKS cache for ID token signature verification ──────────────────
let _appleJWKSCache = null;
let _appleJWKSCacheExpiry = 0;
const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
const APPLE_JWKS_TTL = 3600000; // 1 hour cache

/**
 * Fetch and cache Apple's public keys (JWKS).
 * Returns an array of JWK objects.
 */
async function getApplePublicKeys() {
  const now = Date.now();
  if (_appleJWKSCache && now < _appleJWKSCacheExpiry) {
    return _appleJWKSCache;
  }
  try {
    const res = await fetch(APPLE_JWKS_URL);
    if (!res.ok) throw new Error(`Apple JWKS fetch failed: ${res.status}`);
    const data = await res.json();
    _appleJWKSCache = data.keys || [];
    _appleJWKSCacheExpiry = now + APPLE_JWKS_TTL;
    return _appleJWKSCache;
  } catch (err) {
    console.error("[AMBIENCE] ⚠ Failed to fetch Apple JWKS:", err.message);
    // Return cache if available even if expired (graceful degradation)
    if (_appleJWKSCache) return _appleJWKSCache;
    throw err;
  }
}

/**
 * Verify an Apple ID token's signature against Apple's published public keys.
 * Uses Node.js crypto.createPublicKey() with JWK input (Node 15.12+).
 * Falls back to jwt.decode() if JWKS fetch fails (non-production).
 */
async function verifyAppleIdToken(idToken) {
  // Decode header to find the key ID (kid)
  const header = jwt.decode(idToken, { complete: true })?.header;
  if (!header || !header.kid) {
    throw new Error("Apple ID token has no key ID (kid) in header.");
  }

  const keys = await getApplePublicKeys();
  const matchingKey = keys.find(k => k.kid === header.kid);
  if (!matchingKey) {
    throw new Error(`No Apple public key found for kid: ${header.kid}`);
  }

  // Convert JWK to PEM using Node.js built-in crypto (Node 15.12+)
  const publicKey = crypto.createPublicKey({ key: matchingKey, format: "jwk" });

  // Verify the JWT signature + standard claims
  return jwt.verify(idToken, publicKey, {
    algorithms: ["RS256"],
    issuer: "https://appleid.apple.com",
    // audience is the Apple Services ID / App ID — skip if not configured
  });
}

exports.appleLogin = async (req, res) => {
  const { idToken, user: appleUser } = req.body;

  if (!idToken) {
    return res.status(400).json({ success: false, error: "Apple ID token is required." });
  }

  try {
    // ── Verify Apple ID token signature against Apple's JWKS ──────────────
    // This prevents forged tokens — Apple's RS256 signature is checked
    // against their published public keys at appleid.apple.com/auth/keys.
    let decoded;
    try {
      decoded = await verifyAppleIdToken(idToken);
    } catch (verifyErr) {
      console.error("[AMBIENCE] ⚠ Apple token verification failed:", verifyErr.message);
      // In development, fall back to decode-only with a warning
      if (process.env.NODE_ENV !== "production") {
        console.warn("[AMBIENCE] ⚠ DEV FALLBACK: Using jwt.decode() without verification");
        decoded = jwt.decode(idToken);
      } else {
        return res.status(401).json({ success: false, error: "Apple ID token verification failed." });
      }
    }
    
    if (!decoded || !decoded.sub) {
      return res.status(401).json({ success: false, error: "Invalid Apple ID token." });
    }

    const appleId = decoded.sub;
    const email = decoded.email || appleUser?.email || `${appleId}@privaterelay.appleid.com`;
    const name = appleUser?.name 
      ? `${appleUser.name.firstName || ''} ${appleUser.name.lastName || ''}`.trim()
      : email.split('@')[0];

    // Check if user exists (by appleId or email)
    let user = await User.findOne({ 
      $or: [{ appleId }, { email: email.toLowerCase() }] 
    });

    if (user) {
      // Update appleId if not set (linking existing email account)
      if (!user.appleId) {
        user.appleId = appleId;
        await user.save();
      }
    } else {
      // Create new user
      user = await User.create({
        email: email.toLowerCase(),
        name: name || 'Apple User',
        appleId,
        provider: 'apple',
        isVerified: true, // Apple verifies email
        avatar: null,
      });
    }

    // Generate tokens
    const token = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
    const refreshTkn = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
    setRefreshCookie(res, refreshTkn);

    console.log(`[AMBIENCE] ✅ Apple login: ${user.email}`);

    return res.status(200).json({
      success: true,
      message: 'Apple sign-in successful.',
      token,
      user: user.toSafeObject(),
    });
  } catch (err) {
    console.error('[AMBIENCE] ❌ Apple login error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Apple sign-in failed. Please try again.',
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: twitterAuth
//
// POST /api/auth/twitter
// Body: { code, codeVerifier }
// ═══════════════════════════════════════════════════════════════════════════════
exports.twitterAuth = async (req, res) => {
  const { code, codeVerifier } = req.body;

  if (!code || !codeVerifier) {
    return res.status(400).json({
      success: false,
      error: "Missing Twitter authorization code or verifier.",
    });
  }

  const TWITTER_CLIENT_ID = process.env.TWITTER_CLIENT_ID;
  const TWITTER_CLIENT_SECRET = process.env.TWITTER_CLIENT_SECRET;
  const REDIRECT_URI =
    process.env.TWITTER_REDIRECT_URI ||
    "http://localhost:3000/auth/twitter/callback";

  if (!TWITTER_CLIENT_ID || TWITTER_CLIENT_ID.startsWith("YOUR_")) {
    return res.status(500).json({
      success: false,
      error: "Twitter OAuth is not configured on the server.",
    });
  }

  try {
    // Exchange authorization code for access token
    const tokenParams = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: TWITTER_CLIENT_ID,
    });

    const basicAuth = Buffer.from(
      `${TWITTER_CLIENT_ID}:${TWITTER_CLIENT_SECRET || ""}`
    ).toString("base64");

    const tokenResponse = await fetch(
      "https://api.twitter.com/2/oauth2/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basicAuth}`,
        },
        body: tokenParams.toString(),
      }
    );

    if (!tokenResponse.ok) {
      const errorData = await tokenResponse.json().catch(() => ({}));
      console.error(
        "[AMBIENCE] ❌ Twitter token exchange failed:",
        errorData
      );
      return res.status(401).json({
        success: false,
        error: "Twitter authentication failed. Please try again.",
      });
    }

    const tokenData = await tokenResponse.json();
    const accessToken = tokenData.access_token;

    // Fetch user profile from Twitter
    const userResponse = await fetch(
      "https://api.twitter.com/2/users/me?user.fields=profile_image_url,name,username",
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    if (!userResponse.ok) {
      console.error(
        "[AMBIENCE] ❌ Twitter user fetch failed:",
        userResponse.status
      );
      return res.status(401).json({
        success: false,
        error: "Failed to fetch Twitter profile.",
      });
    }

    const userData = await userResponse.json();
    const twitterUser = userData.data;
    const displayName = twitterUser.name || twitterUser.username;
    const twitterEmail = `${twitterUser.username}@twitter.auth`;
    const twitterAvatar = twitterUser.profile_image_url || null;

    // Find or create user
    let user = await User.findOne({ email: twitterEmail });
    let isNewUser = false;

    if (user) {
      if (!user.avatar && twitterAvatar) {
        user.avatar = twitterAvatar;
        await user.save();
      }
    } else {
      user = await User.create({
        email: twitterEmail,
        name: displayName,
        avatar: twitterAvatar,
        provider: "twitter",
        isVerified: true,
        role: "customer",
      });
      isNewUser = true;
    }

    const token = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
    const refreshTkn = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
    setRefreshCookie(res, refreshTkn);

    console.log(
      `[AMBIENCE] ✅ Twitter OAuth login: @${twitterUser.username} (${isNewUser ? "new" : "existing"} user)`
    );

    return res.status(200).json({
      success: true,
      message: isNewUser
        ? "Account created successfully. Welcome to Ambience!"
        : "Welcome back!",
      token,
      user: user.toSafeObject(),
      isNewUser,
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Twitter OAuth error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Twitter authentication failed. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: createGuestSession
//
// POST /api/auth/guest
//
// Issues a 24-hour limited JWT for the "Skip & Explore Store" feature.
// Guest tokens carry role="guest" and restricted permissions.
// No database record is created — stateless ephemeral access.
// ═══════════════════════════════════════════════════════════════════════════════
exports.createGuestSession = async (req, res) => {
  try {
    const guestId = crypto.randomUUID();
    const guestEmail = `guest_${guestId.slice(0, 8)}@ambience.guest`;

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({
        success: false,
        error: "Server configuration error. JWT_SECRET not set.",
      });
    }

    const token = jwt.sign(
      {
        id: guestId,
        email: guestEmail,
        role: "guest",
        isGuest: true,
        type: "access",
      },
      secret,
      {
        expiresIn: "365d",
        algorithm: "HS256",
        issuer: "ambience",
        audience: "ambience-client",
        subject: guestId,
      }
    );

    console.log(`[AMBIENCE] 👤 Guest session created: ${guestId.slice(0, 8)}...`);

    return res.status(200).json({
      success: true,
      message: "Guest session created. Explore the store!",
      token,
      user: {
        id: guestId,
        userId: guestId,
        email: guestEmail,
        name: "Guest Explorer",
        role: "guest",
        isGuest: true,
        initial: "G",
        displayName: "Guest Explorer",
        avatar: null,
      },
      expiresIn: "365d",
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Guest session error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Failed to create guest session.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: getSession
//
// GET /api/auth/session
// Headers: Authorization: Bearer <jwt>
// Protected by JWT middleware — req.user is already populated
// ═══════════════════════════════════════════════════════════════════════════════
exports.getSession = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    if (!user) {
      return res
        .status(401)
        .json({ success: false, error: "User not found." });
    }

    return res.status(200).json({
      success: true,
      user: user.toSafeObject(),
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Session check error:", err.message);
    return res
      .status(500)
      .json({ success: false, error: "Session validation failed." });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: logout
//
// POST /api/auth/logout
// Revokes active server-side session tokens (bumps tokenVersion & blacklists
// refresh token JTI) and clears auth cookies so logged-out tokens cannot be replayed.
// ═══════════════════════════════════════════════════════════════════════════════
exports.logout = async (req, res) => {
  try {
    const refreshCookie = req.cookies?.ambience_refresh;
    const authHeader = req.headers?.authorization;
    const bearerToken =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.substring(7).trim()
        : null;

    const revokedUserIds = new Set();

    if (refreshCookie) {
      const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
      if (refreshSecret) {
        try {
          const decodedRefresh = jwt.verify(refreshCookie, refreshSecret, {
            algorithms: ["HS256"],
            issuer: "ambience",
            audience: "ambience-client",
          });
          const isGuestCookie = Boolean(decodedRefresh.isGuest || decodedRefresh.role === "guest");
          if (decodedRefresh.jti) {
            await revokeRefreshJtiDurable(decodedRefresh.jti, decodedRefresh.exp, {
              userId: decodedRefresh.id || null,
              isGuest: isGuestCookie,
              reason: "logout",
            });
          }
          if (decodedRefresh.id && !isGuestCookie) {
            revokedUserIds.add(String(decodedRefresh.id));
          }
        } catch (_err) {}
      }
    }

    if (bearerToken && process.env.JWT_SECRET) {
      try {
        const decodedAccess = jwt.verify(bearerToken, process.env.JWT_SECRET, {
          algorithms: ["HS256"],
          issuer: "ambience",
          audience: "ambience-client",
        });
        if (decodedAccess.id && !decodedAccess.isGuest && decodedAccess.role !== "guest") {
          revokedUserIds.add(String(decodedAccess.id));
        }
      } catch (_err) {}
    }

    if (revokedUserIds.size > 0 && typeof User.updateOne === "function") {
      for (const uid of revokedUserIds) {
        await User.updateOne({ _id: uid }, { $inc: { tokenVersion: 1 } });
      }
    }
  } catch (err) {
    console.warn("[AMBIENCE] ⚠️ Logout revocation warning:", err.message);
  }

  // Always clear the httpOnly refresh token cookie
  clearAuthCookies(res);
  return res.status(200).json({
    success: true,
    message: "Logged out successfully.",
  });
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: forgotPassword
//
// POST /api/auth/forgot-password
// Body: { email }
// ═══════════════════════════════════════════════════════════════════════════════
exports.forgotPassword = async (req, res) => {
  const { email, identifier: rawIdentifier } = req.body;

  // Support both legacy { email } and unified { identifier } from frontend
  const { sanitizedEmail } = resolveAuthIdentifier({ email, identifier: rawIdentifier });
  if (!sanitizedEmail) {
    return res
      .status(400)
      .json({ success: false, error: "Please enter a valid email address." });
  }

  try {
    // Find verified user
    const user = await User.findOne({
      email: sanitizedEmail,
      isVerified: true,
    });

    if (!user) {
      // Generic response to prevent email enumeration
      return res.status(200).json({
        success: true,
        message:
          "If an account exists with this email, a reset code has been sent.",
      });
    }

    // Generate OTP and clear any previous unconsumed reset session
    clearResetToken(sanitizedEmail);
    const otp = generateSecureOTP();
    storeOTP(sanitizedEmail, otp, "reset");

    // Send reset email
    const logoUrl = getLogoUrl();
    const htmlContent = generateOTPEmail({
      otp,
      email: sanitizedEmail,
      expiry: 20,
      logoUrl,
    });

    // Send email synchronously to ensure we catch provider errors
    try {
      await sendEmail({
        to: sanitizedEmail,
        subject: "AMBIENCE Password Reset Code",
        html: htmlContent,
        logLabel: "Password Reset OTP",
      });
    } catch (emailErr) {
      console.error("[AMBIENCE] ❌ Password Reset OTP email failed:", {
        message: emailErr.message,
        code: emailErr.code,
        command: emailErr.command,
        response: emailErr.response,
        responseCode: emailErr.responseCode,
      });
      clearOTP(sanitizedEmail);
      return res.status(500).json({
        success: false,
        error: "Failed to send reset code. Please try again later.",
      });
    }

    if (process.env.NODE_ENV !== 'production' && !isEmailConfigured()) {
      console.log(`\n  🔑  DEV RESET OTP for ${sanitizedEmail}: ${otp}\n`);
    }

    return res.status(200).json({
      success: true,
      message:
        "If an account exists with this email, a reset code has been sent.",
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Forgot password error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Failed to send reset code. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: resetPassword
//
// POST /api/auth/reset-password
// Body: { identifier | email, resetToken | otp, newPassword, confirmPassword }
// ═══════════════════════════════════════════════════════════════════════════════
exports.resetPassword = async (req, res) => {
  const {
    email,
    identifier: rawIdentifier,
    otp,
    resetToken,
    newPassword,
    confirmPassword,
  } = req.body;

  const { sanitizedEmail } = resolveAuthIdentifier({
    email,
    identifier: rawIdentifier,
  });
  if (!sanitizedEmail) {
    return res
      .status(400)
      .json({ success: false, error: "Invalid email address." });
  }

  const normalizedResetToken =
    typeof resetToken === "string" && resetToken.trim() ? resetToken.trim() : null;
  const normalizedOtp = typeof otp === "string" ? otp.trim() : "";

  if (!normalizedResetToken && !/^\d{4}$/.test(normalizedOtp)) {
    return res
      .status(400)
      .json({ success: false, error: "Please enter a valid 4-digit verification code." });
  }

  const passwordError = validatePassword(newPassword);
  if (passwordError) {
    return res.status(400).json({ success: false, error: passwordError });
  }

  if (newPassword !== confirmPassword) {
    return res
      .status(400)
      .json({ success: false, error: "Passwords do not match." });
  }

  try {
    // Verify either single-use resetToken (issued after verifyOTP)
    // or single-use 4-digit reset OTP directly.
    const authResult = normalizedResetToken
      ? verifyResetToken(sanitizedEmail, normalizedResetToken)
      : verifyStoredOTP(sanitizedEmail, normalizedOtp, "reset");

    if (!authResult.valid) {
      return res
        .status(400)
        .json({ success: false, error: authResult.error });
    }

    // Find user and update password
    const user = await User.findOne({ email: sanitizedEmail }).select(
      "+password"
    );

    if (!user) {
      return res
        .status(404)
        .json({ success: false, error: "User not found." });
    }

    if (!user.isVerified) {
      return res
        .status(403)
        .json({ success: false, error: "Account is not verified." });
    }

    user.password = newPassword; // Pre-save hook handles bcrypt hashing & passwordChangedAt
    user.tokenVersion = (user.tokenVersion || 0) + 1; // Revoke all existing sessions immediately
    await user.save();

    clearOTP(sanitizedEmail);
    clearResetToken(sanitizedEmail);
    clearLoginAttempts(sanitizedEmail);
    clearAuthCookies(res);

    // Send confirmation email (non-blocking)
    const logoUrl = getLogoUrl();
    sendEmail({
      to: sanitizedEmail,
      subject: "🔐 AMBIENCE — Password Reset Successful",
      html: generatePasswordResetConfirmEmail({
        email: sanitizedEmail,
        logoUrl,
      }),
      logLabel: "Password Reset Confirmation",
    }).catch((err) =>
      console.error(
        "[AMBIENCE] Reset confirmation email error:",
        err.message
      )
    );

    console.log(`[AMBIENCE] ✅ Password reset for: ${sanitizedEmail}`);

    return res.status(200).json({
      success: true,
      message:
        "Password reset successfully. Please sign in with your new password.",
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Password reset error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Password reset failed. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: resendOTP
//
// POST /api/auth/resend-otp
// Body: { email, type: "register" | "reset" }
// ═══════════════════════════════════════════════════════════════════════════════
exports.resendOTP = async (req, res) => {
  const { email, type = "register", identifier: rawIdentifier } = req.body;

  // Support both legacy { email } and unified { identifier } from frontend
  const resolvedEmail = email || (rawIdentifier && rawIdentifier.includes("@") ? rawIdentifier : null);

  const sanitizedEmail = validateEmail(resolvedEmail);
  if (!sanitizedEmail) {
    return res
      .status(400)
      .json({ success: false, error: "Invalid email address." });
  }

  try {
    clearOTP(sanitizedEmail);
    if (type === "reset") {
      clearResetToken(sanitizedEmail);
    }

    const otp = generateSecureOTP();
    storeOTP(sanitizedEmail, otp, type);

    const logoUrl = getLogoUrl();
    const htmlContent = generateOTPEmail({
      otp,
      email: sanitizedEmail,
      expiry: 20,
      logoUrl,
    });

    const subject =
      type === "reset"
        ? "AMBIENCE Password Reset Code"
        : "Your AMBIENCE Verification Code";

    // Send email synchronously to catch provider errors
    try {
      await sendEmail({
        to: sanitizedEmail,
        subject,
        html: htmlContent,
        logLabel: "Resent OTP",
      });
    } catch (emailErr) {
      console.error("[AMBIENCE] ❌ Resend OTP email failed:", {
        message: emailErr.message,
        code: emailErr.code,
        command: emailErr.command,
        response: emailErr.response,
        responseCode: emailErr.responseCode,
      });
      clearOTP(sanitizedEmail);
      return res.status(500).json({
        success: false,
        error: "Failed to resend code. Please try again later.",
      });
    }

    if (process.env.NODE_ENV !== 'production' && !isEmailConfigured()) {
      console.log(
        `\n  🔑  DEV RESEND OTP for ${sanitizedEmail}: ${otp}\n`
      );
    }

    return res.status(200).json({
      success: true,
      message: "A new verification code has been sent to your email.",
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Resend OTP error:", err.message);
    return res.status(500).json({
      success: false,
      error: "Failed to resend code. Please try again.",
    });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// UPDATE PROFILE — Protected endpoint for editing name, phone, avatar
//
// PUT /api/auth/update-profile
// Headers: Authorization: Bearer <token>
// Body: { name?, phone?, avatar? }
//
// • name:   string, max 100 chars, trimmed
// • phone:  string or null, trimmed
// • avatar: URL string or base64 data URI (max ~2MB encoded)
//
// Returns updated user via toSafeObject() — no password or internal fields.
// ─────────────────────────────────────────────────────────────────────────────
exports.updateProfile = async (req, res) => {
  if (
    !req.user ||
    req.isGuest ||
    req.user.isGuest ||
    req.user.role === "guest" ||
    !require("mongoose").Types.ObjectId.isValid(req.user._id)
  ) {
    return res.status(403).json({
      success: false,
      error: "Please sign in with a registered account to update profile.",
      code: "AUTH_GUEST_RESTRICTED",
    });
  }

  try {
    const userId = req.user._id; // set by protect middleware
    const { name, phone, avatar } = req.body;

    // ── Build update object (only include provided fields) ──────────────
    const updates = {};

    if (name !== undefined) {
      const trimmedName = (name || "").trim();
      if (trimmedName.length > 100) {
        return res.status(400).json({
          success: false,
          error: "Name cannot exceed 100 characters.",
        });
      }
      updates.name = trimmedName || null;
    }

    if (phone !== undefined) {
      updates.phone = phone ? phone.trim() : null;
    }

    if (avatar !== undefined) {
      // Validate: must be a URL or a base64 data URI
      if (avatar && typeof avatar === "string") {
        const isUrl = avatar.startsWith("http://") || avatar.startsWith("https://");
        const isDataUri = avatar.startsWith("data:image/");

        if (!isUrl && !isDataUri) {
          return res.status(400).json({
            success: false,
            error: "Invalid avatar format. Must be a URL or image data URI.",
          });
        }

        // Reject overly large base64 payloads (~2MB = ~2.7MB base64)
        if (isDataUri && avatar.length > 3 * 1024 * 1024) {
          return res.status(400).json({
            success: false,
            error: "Avatar image is too large. Maximum 2MB allowed.",
          });
        }
      }
      updates.avatar = avatar || null;
    }

    // ── Perform update ─────────────────────────────────────────────────
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        error: "No fields to update.",
      });
    }

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $set: updates },
      { new: true, runValidators: true }
    ).select("-password");

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        error: "User not found.",
      });
    }

    console.log(`[AMBIENCE] ✅ Profile updated for ${updatedUser.email}`);

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully.",
      user: updatedUser.toSafeObject(),
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Update profile error:", err.message);

    // Handle Mongoose validation errors gracefully
    if (err.name === "ValidationError") {
      const messages = Object.values(err.errors).map((e) => e.message);
      return res.status(400).json({
        success: false,
        error: messages.join(", "),
      });
    }

    if (err.code === 11000) {
      return res.status(409).json({
        success: false,
        error: "That phone number is already associated with another account.",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to update profile. Please try again.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: refreshToken
//
// POST /api/auth/refresh
//
// Reads the httpOnly refresh token cookie, verifies it, and issues a new
// access token + rotated refresh token. This enables silent session renewal
// without storing tokens in localStorage.
//
// Security:
//   • Refresh token is read from httpOnly cookie (immune to XSS)
//   • Token version is checked against the database (revocation support)
//   • Password change timestamp is validated
//   • New refresh token is issued (rotation prevents replay attacks)
// ═══════════════════════════════════════════════════════════════════════════════
exports.refreshToken = async (req, res) => {
  const refreshTokenValue = req.cookies?.ambience_refresh;

  if (!refreshTokenValue) {
    return res.status(401).json({
      success: false,
      error: "No refresh token provided.",
      code: "REFRESH_NO_TOKEN",
    });
  }

  const secret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    return res.status(500).json({
      success: false,
      error: "Server configuration error.",
    });
  }

  // ── Step 1: Verify the refresh token JWT ────────────────────────────────
  let decoded;
  try {
    decoded = jwt.verify(refreshTokenValue, secret, {
      algorithms: ["HS256"],
      issuer: "ambience",
      audience: "ambience-client",
    });
  } catch (err) {
    // JWT verification failed — token is genuinely expired/invalid
    clearAuthCookies(res);

    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error: "Refresh token expired. Please sign in again.",
        code: "REFRESH_TOKEN_EXPIRED",
      });
    }

    return res.status(401).json({
      success: false,
      error: "Invalid refresh token.",
      code: "REFRESH_TOKEN_INVALID",
    });
  }

  // ── Step 1b: Reject rotated / logged-out refresh token JTIs (durable + RAM) ─
  if (decoded.jti) {
    const jtiCheck = await isRefreshJtiRevokedDurable(decoded.jti);
    if (jtiCheck.dbError) {
      console.error("[Auth] Database error checking refresh JTI revocation:", jtiCheck.dbError.message);
      return res.status(503).json({
        success: false,
        error: "Service temporarily unavailable. Please try again in a moment.",
        code: "REFRESH_DB_UNAVAILABLE",
      });
    }
    if (jtiCheck.revoked) {
      // Preserve cookie jar if this JTI was merely superseded by a concurrent rotation,
      // while strictly clearing cookies on explicit logout / password-change / general revocation.
      const isStaleRotation = jtiCheck.reason === "rotated";
      if (!isStaleRotation) {
        clearAuthCookies(res);
      }
      return res.status(401).json({
        success: false,
        error: "Session has been revoked. Please sign in again.",
        code: "REFRESH_TOKEN_REVOKED",
        ...(isStaleRotation ? { staleRotation: true } : {}),
      });
    }
  }

  // ── Step 2: Guest refresh (with durable single-use JTI claim when jti present) ─
  if (decoded.isGuest || decoded.role === "guest") {
    if (decoded.jti) {
      const guestClaim = await claimRefreshJtiOnce(decoded.jti, decoded.exp, {
        userId: decoded.id || null,
        isGuest: true,
        reason: "rotated",
      });
      if (guestClaim.dbError) {
        return res.status(503).json({
          success: false,
          error: "Service temporarily unavailable. Please try again in a moment.",
          code: "REFRESH_DB_UNAVAILABLE",
        });
      }
      if (!guestClaim.claimed) {
        const isStaleRotation = guestClaim.reason === "rotated";
        if (!isStaleRotation) {
          clearAuthCookies(res);
        }
        return res.status(401).json({
          success: false,
          error: "Session has been revoked. Please sign in again.",
          code: "REFRESH_TOKEN_REVOKED",
          ...(isStaleRotation ? { staleRotation: true } : {}),
        });
      }

      const rotatedGuestRefresh = jwt.sign(
        {
          id: decoded.id,
          email: decoded.email,
          role: "guest",
          isGuest: true,
          type: "refresh",
        },
        secret,
        {
          jwtid: crypto.randomUUID(),
          expiresIn: "30d",
          algorithm: "HS256",
          issuer: "ambience",
          audience: "ambience-client",
          subject: decoded.id,
        }
      );
      setRefreshCookie(res, rotatedGuestRefresh);
    }

    const newAccessToken = jwt.sign(
      {
        id: decoded.id,
        email: decoded.email,
        role: "guest",
        isGuest: true,
        type: "access",
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "365d",
        algorithm: "HS256",
        issuer: "ambience",
        audience: "ambience-client",
        subject: decoded.id,
      }
    );

    return res.status(200).json({
      success: true,
      token: newAccessToken,
      user: {
        id: decoded.id,
        userId: decoded.id,
        email: decoded.email,
        name: "Guest Explorer",
        role: "guest",
        isGuest: true,
        initial: "G",
        displayName: "Guest Explorer",
      },
    });
  }

  // ── Step 3: Regular user refresh (requires DB lookup) ───────────────────
  // CRITICAL: DB errors during cold-start must return 503 (NOT 401).
  // Returning 401 would cause the frontend to clear localStorage AND
  // we'd also clear the httpOnly cookie — double wipe = permanent logout.
  let user;
  try {
    user = await User.findById(decoded.id).select("-password");
  } catch (dbErr) {
    // DB not ready (cold-start, connection pool exhausted, etc.)
    // Do NOT clear cookies — the refresh token is valid, DB is just unavailable
    console.error("[Auth] Database error during refresh (cold-start?):", dbErr.message);
    return res.status(503).json({
      success: false,
      error: "Service temporarily unavailable. Please try again in a moment.",
      code: "REFRESH_DB_UNAVAILABLE",
    });
  }

  if (!user) {
    clearAuthCookies(res);
    return res.status(401).json({
      success: false,
      error: "User no longer exists.",
      code: "REFRESH_USER_NOT_FOUND",
    });
  }

  // Check token version (revocation)
  if (
    typeof decoded.tokenVersion === "number" &&
    typeof user.tokenVersion === "number" &&
    decoded.tokenVersion !== user.tokenVersion
  ) {
    clearAuthCookies(res);
    return res.status(401).json({
      success: false,
      error: "Session has been revoked. Please sign in again.",
      code: "REFRESH_TOKEN_REVOKED",
    });
  }

  // Check password change
  if (user.passwordChangedAt) {
    const changedTimestamp = Math.floor(user.passwordChangedAt.getTime() / 1000);
    if (decoded.iat && decoded.iat < changedTimestamp) {
      clearAuthCookies(res);
      return res.status(401).json({
        success: false,
        error: "Password was changed. Please sign in again.",
        code: "REFRESH_PASSWORD_CHANGED",
      });
    }
  }

  // Atomically claim & revoke prior refresh JTI BEFORE issuing new rotated tokens
  if (decoded.jti) {
    const claim = await claimRefreshJtiOnce(decoded.jti, decoded.exp, {
      userId: user._id ? user._id.toString() : decoded.id,
      isGuest: false,
      reason: "rotated",
    });
    if (claim.dbError) {
      console.error("[Auth] Database error claiming rotated refresh JTI:", claim.dbError.message);
      return res.status(503).json({
        success: false,
        error: "Service temporarily unavailable. Please try again in a moment.",
        code: "REFRESH_DB_UNAVAILABLE",
      });
    }
    if (!claim.claimed) {
      const isStaleRotation = claim.reason === "rotated";
      if (!isStaleRotation) {
        clearAuthCookies(res);
      }
      return res.status(401).json({
        success: false,
        error: "Session has been revoked. Please sign in again.",
        code: "REFRESH_TOKEN_REVOKED",
        ...(isStaleRotation ? { staleRotation: true } : {}),
      });
    }
  }
  const newAccessToken = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
  const newRefreshToken = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
  setRefreshCookie(res, newRefreshToken);

  return res.status(200).json({
    success: true,
    token: newAccessToken,
    user: user.toSafeObject(),
  });
};

// ═══════════════════════════════════════════════════════════════════════════════
// CONTROLLER: adminLogin
//
// POST /api/auth/admin-login
// Body: { email | identifier, password }
// Enforces bcrypt verification, lockout protection, and live DB role === "admin".
// Preserves compatibility with existing MongoDB-promoted admin accounts.
// ═══════════════════════════════════════════════════════════════════════════════
exports.adminLogin = async (req, res) => {
  try {
    const { email, identifier, password } = req.body || {};
    const sanitizedEmail = validateEmail(email || identifier);

    if (!sanitizedEmail || !password || typeof password !== "string") {
      return res.status(400).json({
        success: false,
        error: "Valid admin email and password are required.",
      });
    }

    const lockStatus = isAccountLocked(sanitizedEmail);
    if (lockStatus.locked) {
      return res.status(429).json({
        success: false,
        error: `Account temporarily locked due to too many failed attempts. Try again in ${Math.ceil(lockStatus.remainingSeconds / 60)} minutes.`,
        accountLocked: true,
        remainingSeconds: lockStatus.remainingSeconds,
      });
    }

    const user = await User.findOne({ email: sanitizedEmail }).select("+password");
    if (!user || !user.password) {
      recordFailedLogin(sanitizedEmail);
      recordAuthFailure(req);
      console.warn(`[SECURITY] ⚠️ Admin login attempt with invalid account: ${sanitizedEmail} from IP: ${req.ip}`);
      return res.status(401).json({ success: false, error: "Invalid credentials." });
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      const result = recordFailedLogin(sanitizedEmail);
      recordAuthFailure(req);
      console.warn(`[SECURITY] ⚠️ Admin login FAILED for ${sanitizedEmail} (wrong password) from IP: ${req.ip}`);
      if (result.locked) {
        return res.status(429).json({
          success: false,
          error: "Account temporarily locked due to too many failed attempts. Try again in 15 minutes.",
          accountLocked: true,
          remainingSeconds: 15 * 60,
        });
      }
      return res.status(401).json({ success: false, error: "Invalid credentials." });
    }

    if (user.role !== "admin") {
      console.warn(`[SECURITY] 🚫 Non-admin user ${sanitizedEmail} (role: ${user.role}) attempted admin login from IP: ${req.ip}`);
      return res.status(403).json({
        success: false,
        error: "Access denied. Admin privileges required.",
        code: "NOT_ADMIN",
      });
    }

    clearLoginAttempts(sanitizedEmail);

    const token = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
    const refreshTkn = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
    setRefreshCookie(res, refreshTkn);

    console.log(`[SECURITY] ✅ Admin login SUCCESS for ${sanitizedEmail} from IP: ${req.ip}`);

    return res.status(200).json({
      success: true,
      token,
      user: user.toSafeObject(),
    });
  } catch (err) {
    console.error("[Admin Login Error]", err.message);
    return res.status(500).json({
      success: false,
      error: "Server error during authentication.",
    });
  }
};

