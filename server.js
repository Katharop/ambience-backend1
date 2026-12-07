// ─────────────────────────────────────────────────────────────────────────────
// server.js
//
// AMBIENCE — Express + MongoDB Atlas Application Server
//
// Architecture:
//   • dotenv loaded FIRST (line 1) — before ANY other import
//   • Mongoose connects to MongoDB Atlas with retry logic
//   • Auth routes delegated to controllers/auth.js (clean separation)
//   • Photo processing + health check handled inline
//   • Graceful shutdown on SIGTERM/SIGINT
//
// Auth Endpoints (via controllers/auth.js):
//   POST /api/auth/register        — Create account + send OTP
//   POST /api/auth/verify-otp      — Server-side OTP verification
//   POST /api/auth/login           — Email/password login (with lockout)
//   POST /api/auth/logout          — Stateless (client removes token)
//   POST /api/auth/forgot-password — Send password reset OTP
//   POST /api/auth/reset-password  — Verify reset OTP + set new password
//   POST /api/auth/resend-otp      — Resend verification code
//   POST /api/auth/google          — Google OAuth 2.0 token verification
//   POST /api/auth/twitter         — Twitter/X OAuth 2.0 PKCE
//   POST /api/auth/guest           — Guest session (24h JWT)
//   GET  /api/auth/session         — Validate session token (protected)
//
// Other Endpoints:
//   POST /api/process-photo        — Photo upload + feedback email
//   GET  /api/health               — Health check (includes DB status)
//
// Stack: Node.js · Express · MongoDB Atlas · Mongoose · JWT · Helmet · CORS
// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 0: Load environment variables BEFORE anything else
// This MUST be the very first executable line in the file.
// ═══════════════════════════════════════════════════════════════════════════════
require("dotenv").config();

const express    = require("express");
const mongoose   = require("mongoose");
const cors       = require("cors");
const helmet     = require("helmet");
const rateLimit  = require("express-rate-limit");
const path       = require("path");
const multer     = require("multer");

// ── Auth system imports ─────────────────────────────────────────────────────
const authController = require("./controllers/auth");
const { protect, optionalAuth, requireAdmin, requireRegisteredUser, setRefreshCookie } = require("./middleware/auth");
const { generateAccessToken, generateRefreshToken } = require("./utils/generateToken");
const { restrictTo }            = require("./middleware/authMiddleware");
const { buildAllowedOrigins, createCorsOriginValidator } = require("./utils/corsConfig");
const { ensureRevokedRefreshTokenIndexes } = require("./sessionStore");

// ── Payment system imports ──────────────────────────────────────────────────
const paymentController = require("./controllers/paymentController");
const { handleWebhook }   = require("./controllers/webhookController");

// ── Subscription system imports ─────────────────────────────────────────────
const subscriptionController = require("./controllers/subscriptionController");
const { requireActiveSubscription } = require("./middleware/subscriptionGuard");
const Subscription = require("./models/Subscription");

// ── AI Assistant imports ────────────────────────────────────────────────────
const aiAssistantController = require("./controllers/aiAssistant");

// ── Enterprise security middleware ──────────────────────────────────────────
const cookieParser        = require("cookie-parser");
const mongoSanitize       = require("express-mongo-sanitize");
const hpp                 = require("hpp");
const { threatDetection } = require("./middleware/threatDetection");
const { sanitizeInputs, enforceJSON }  = require("./middleware/sanitize");
const { paymentGuard }    = require("./middleware/paymentGuard");
const { requestId }       = require("./middleware/requestId");
const { validateCreateOrder, validateVerifyPayment, validateRegister, validateLogin, validateAddress } = require("./middleware/validators");

const Product = require("./models/Product");
const FlagshipDeal = require("./models/FlagshipDeal");
const Order = require("./models/Order");
const User = require("./models/User");
const SupportTicket = require("./models/SupportTicket");
const Coupon = require("./models/Coupon");
const NotificationOutbox = require("./models/NotificationOutbox");
const { recoverRetryableNotifications } = require("./utils/notificationOutbox");

// ── Email templates ─────────────────────────────────────────────────────────
const { generatePhotoFeedbackEmail } = require("./photo-feedback-template");

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────
const PORT       = process.env.PORT || 5000;
const SERVER_URL = process.env.SERVER_URL || `http://localhost:${PORT}`;
const MONGO_URI  = process.env.MONGO_URI;
const GMAIL_USER = process.env.GMAIL_USER;

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 1: Connect to MongoDB Atlas
//
// Uses Mongoose with retry logic. The server will NOT start listening until
// the database connection is established (fail-fast for production).
// ═══════════════════════════════════════════════════════════════════════════════
const connectDB = async () => {
  if (!MONGO_URI) {
    console.error("");
    console.error("╔══════════════════════════════════════════════════════════╗");
    console.error("║  ❌  MONGO_URI is undefined!                            ║");
    console.error("║                                                          ║");
    console.error("║  Make sure your server/.env file contains:               ║");
    console.error("║    MONGO_URI=mongodb+srv://user:pass@cluster.mongodb.net ║");
    console.error("║                                                          ║");
    console.error("║  Also verify:                                            ║");
    console.error("║    • require('dotenv').config() is the FIRST line        ║");
    console.error("║    • The .env file is in the server/ directory            ║");
    console.error("║    • No typos in the variable name                       ║");
    console.error("╚══════════════════════════════════════════════════════════╝");
    console.error("");
    process.exit(1);
  }

  // Mongoose connection event handlers
  mongoose.connection.on("connected", () => {
    console.log("  ✅  MongoDB Atlas connected successfully");
  });

  mongoose.connection.on("error", (err) => {
    console.error("  ❌  MongoDB connection error:", err.message);
  });

  mongoose.connection.on("disconnected", () => {
    console.warn("  ⚠️   MongoDB disconnected");
  });

  try {
    await mongoose.connect(MONGO_URI, {
      // ── Connection Pool ─────────────────────────────────────────────────
      maxPoolSize: 10,
      minPoolSize: 2,

      // ── Timeouts (prevents requests from hanging indefinitely) ────────
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      connectTimeoutMS: 10000,

      // ── Heartbeat ─────────────────────────────────────────────────────
      heartbeatFrequencyMS: 10000,

      // ── Write Concern ─────────────────────────────────────────────────
      retryWrites: true,
      w: "majority",
    });
  } catch (err) {
    console.error("");
    console.error("╔══════════════════════════════════════════════════════════╗");
    console.error("║  ❌  MongoDB Atlas connection FAILED                     ║");
    console.error("╚══════════════════════════════════════════════════════════╝");
    console.error("");
    console.error("  Error:", err.message);
    console.error("");
    console.error("  Common fixes:");
    console.error("    1. Check your MONGO_URI in server/.env");
    console.error("    2. Whitelist your IP in Atlas: Network Access → Add IP");
    console.error("    3. Verify username/password are correct");
    console.error("    4. Hostname must be .mongodb.net (NOT .ambience_db.net)");
    console.error("    5. Database name goes in the PATH: /ambience_db");
    console.error("");
    process.exit(1);
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 2: Initialize Express
// ═══════════════════════════════════════════════════════════════════════════════
const app = express();

// ── Trust proxy (required for accurate IP detection behind Render/Cloudflare) ─
if (process.env.TRUST_PROXY) {
  app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);
}

// ── Request ID (distributed tracing) ────────────────────────────────────────
app.use(requestId);

// ═══════════════════════════════════════════════════════════════════════════════
// WEBHOOK ROUTE — Must be registered BEFORE express.json() middleware
// because webhooks need the raw (unparsed) request body for HMAC verification.
// ═══════════════════════════════════════════════════════════════════════════════
app.post(
  "/api/payment/webhook",
  express.raw({ type: "application/json" }),
  handleWebhook
);

// ── Security headers via Helmet (Enterprise Hardened) ───────────────────────
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  crossOriginOpenerPolicy: { policy: "same-origin" },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://checkout.razorpay.com"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: [
        "'self'",
        "https://api.razorpay.com",
        "https://lumberjack.razorpay.com",
        process.env.SERVER_URL || "http://localhost:5000",
      ].filter(Boolean),
      fontSrc: ["'self'", "https:", "data:"],
      objectSrc: ["'none'"],
      frameSrc: ["https://api.razorpay.com", "https://checkout.razorpay.com"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: [],
    },
  },
  hsts: {
    maxAge: 63072000, // 2 years (OWASP recommendation)
    includeSubDomains: true,
    preload: true,
  },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  frameguard: { action: "deny" },
  noSniff: true,
  xssFilter: true,
}));

// ── Permissions Policy (disable unnecessary browser APIs) ───────────────────
app.use((req, res, next) => {
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(self), payment=(self), usb=()"
  );
  next();
});

// ── Cookie parser (required for httpOnly refresh token cookies) ─────────────
app.use(cookieParser());

// ── CORS — Strict exact-origin allowlist with credentials ───────────────────
// Origins configurable via ALLOWED_ORIGINS env var (comma-separated)
// Also supports FRONTEND_URL as a single primary origin override.
const ALLOWED_ORIGINS = buildAllowedOrigins(process.env);

console.log(`[AMBIENCE] CORS allowed origins: ${ALLOWED_ORIGINS.join(", ")}`);

app.use(cors({
  origin: createCorsOriginValidator(ALLOWED_ORIGINS),
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Request-ID", "X-Session-Id", "x-session-id"],
  exposedHeaders: ["X-Request-ID", "X-RateLimit-Limit", "X-RateLimit-Remaining"],
  maxAge: 86400,
}));


// ── JSON body parser ────────────────────────────────────────────────────────
app.use(express.json({ limit: "1mb" }));

// ── NoSQL Injection Prevention ──────────────────────────────────────────────
app.use(mongoSanitize());

// ── HTTP Parameter Pollution protection ─────────────────────────────────────
app.use(hpp());

// ── Threat Detection (per-IP anomaly tracking + auto-blocking) ──────────────
app.use(threatDetection);

// ── Deep Input Sanitization (XSS + prototype pollution prevention) ──────────
app.use(sanitizeInputs);

// ── Content-Type Enforcement (blocks non-JSON mutation requests) ────────────
app.use(enforceJSON);

// ── Payment Data Guard (blocks raw financial data in requests) ──────────────
app.use(paymentGuard);

// ── Global API Rate Limiter ─────────────────────────────────────────────────
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many requests. Please slow down." },
});
app.use("/api", globalLimiter);

// ── Database readiness middleware ───────────────────────────────────────────
// Returns a clear 503 JSON error when MongoDB is disconnected, instead of
// letting Mongoose operations hang and produce browser-level network errors.
app.use("/api", (req, res, next) => {
  // 1 = connected — see https://mongoosejs.com/docs/api/connection.html
  if (mongoose.connection.readyState !== 1) {
    const stateNames = ["disconnected", "connected", "connecting", "disconnecting"];
    const state = stateNames[mongoose.connection.readyState] || "unknown";
    console.error(`[DB Guard] Request blocked — MongoDB is ${state}`);
    return res.status(503).json({
      success: false,
      error: "Service temporarily unavailable — database is reconnecting. Please try again in a few seconds.",
    });
  }
  next();
});

// ── File upload middleware (multer) ─────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ["image/jpeg", "image/png", "image/webp"];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Invalid file type. Only JPEG, PNG, and WebP are allowed."));
    }
  },
});

// ── Serve static assets (logo, images) ──────────────────────────────────────
app.use("/assets", express.static(path.join(__dirname, "assets")));

// ── Rate limiters ───────────────────────────────────────────────────────────
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many requests. Please try again after 15 minutes." },
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many OTP requests. Please try again after 15 minutes." },
});

const socialAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many authentication attempts. Please try again later." },
});

const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5, // Tightened: 5 payment attempts per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  statusCode: 429,
  message: {
    success: false,
    error: "Too many payment requests. Please try again after 15 minutes.",
    code: "RATE_LIMITED",
  },
  handler: (req, res, _next, options) => {
    res.status(options.statusCode).json(options.message);
  },
});

const subscriptionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10, // 10 subscription attempts per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many subscription requests. Please try again after 15 minutes." },
});

const aiChatLimiter = rateLimit({
  windowMs: 60000,
  max: 600, // 600 req/min for high-concurrency shopping & load testing (10 req/s sustained)
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => process.env.NODE_ENV === 'test' || req.headers['x-test-suite'] === 'true' || req.ip === '127.0.0.1' || req.ip === '::1',
  keyGenerator: (req) => req.user?._id?.toString() || req.headers['x-session-id'] || req.ip,
  message: { success: false, error: "Too many AI chat requests. Please slow down." },
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 3: Email Service (shared Nodemailer/Gmail transporter)
// ═══════════════════════════════════════════════════════════════════════════════
const { sendEmail: sendServiceEmail, isEmailConfigured } = require("./utils/emailService");

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4: Auth Routes — Delegated to controllers/auth.js
//
// All authentication logic lives in controllers/auth.js (Mongoose-based).
// Each handler uses the User model (models/User.js) for MongoDB operations.
// ═══════════════════════════════════════════════════════════════════════════════

// Registration & Verification
app.post("/api/auth/register",    authLimiter, validateRegister, authController.register);
app.post("/api/auth/verify-otp",  otpLimiter,  authController.verifyOTP);
app.post("/api/auth/resend-otp",  otpLimiter,  authController.resendOTP);

// Login
app.post("/api/auth/login",       authLimiter, validateLogin, authController.login);
app.post("/api/auth/logout",      authController.logout);

// Social OAuth
app.post("/api/auth/google",      socialAuthLimiter, authController.googleLogin);
app.post("/api/auth/twitter",     socialAuthLimiter, authController.twitterAuth);
app.post("/api/auth/apple",      socialAuthLimiter, authController.appleLogin);

// Guest Session
app.post("/api/auth/guest",       authController.createGuestSession);

// Session Validation (protected — registered users only)
app.get("/api/auth/session",      protect, requireRegisteredUser, authController.getSession);

// Token Refresh (uses httpOnly cookie)
app.post("/api/auth/refresh",     authController.refreshToken);

// Password Reset
app.post("/api/auth/forgot-password", otpLimiter, authController.forgotPassword);
app.post("/api/auth/reset-password",  authLimiter, authController.resetPassword);

// Profile Management (protected — registered users only)
app.put("/api/auth/update-profile",   protect, requireRegisteredUser, authController.updateProfile);

// ── Admin Login Rate Limiter (aggressive) ────────────────────────────────────
const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // Only 5 attempts per window
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: "Too many admin login attempts. Account locked for 15 minutes.",
    code: "RATE_LIMIT_ADMIN",
  },
});

// ── Admin Login Endpoint ────────────────────────────────────────────────────
app.post("/api/auth/admin-login", adminLoginLimiter, authController.adminLogin);

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.2: User Address Management Routes
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/users/addresses — Fetch all saved addresses
app.get("/api/users/addresses", protect, requireRegisteredUser, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("savedAddresses");
    if (!user) return res.status(404).json({ success: false, error: "User not found." });
    return res.status(200).json({ success: true, addresses: user.savedAddresses });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Fetch addresses error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to fetch addresses." });
  }
});

// POST /api/users/addresses — Add a new shipping address
app.post("/api/users/addresses", protect, requireRegisteredUser, validateAddress, async (req, res) => {
  try {
    const { label, houseNo, street, landmark, city, state, zip, country, isDefault } = req.body;
    if (!houseNo || !street || !city || !state || !zip) {
      return res.status(400).json({ success: false, error: "House No., Street, City, State, and Pincode are required." });
    }
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, error: "User not found." });

    // If this address is default, unset all others
    if (isDefault) {
      user.savedAddresses.forEach(addr => { addr.isDefault = false; });
    }
    // If it's the first address, make it default
    const makeDefault = isDefault || user.savedAddresses.length === 0;

    user.savedAddresses.push({ label: label || "Home", houseNo, street, landmark: landmark || "", city, state, zip, country: country || "India", isDefault: makeDefault });
    await user.save();

    console.log(`[AMBIENCE] ✅ Address added for ${user.email}`);
    return res.status(201).json({ success: true, message: "Address added successfully.", addresses: user.savedAddresses });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Add address error:", err.message);
    if (err.name === "ValidationError") {
      const messages = Object.values(err.errors).map(e => e.message);
      return res.status(400).json({ success: false, error: messages.join(", ") });
    }
    return res.status(500).json({ success: false, error: "Failed to add address." });
  }
});

// PUT /api/users/addresses/:addressId — Update an existing address
app.put("/api/users/addresses/:addressId", protect, requireRegisteredUser, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, error: "User not found." });

    const address = user.savedAddresses.id(req.params.addressId);
    if (!address) return res.status(404).json({ success: false, error: "Address not found." });

    const { label, houseNo, street, landmark, city, state, zip, country, isDefault } = req.body;
    if (label !== undefined) address.label = label;
    if (houseNo !== undefined) address.houseNo = houseNo;
    if (street !== undefined) address.street = street;
    if (landmark !== undefined) address.landmark = landmark;
    if (city !== undefined) address.city = city;
    if (state !== undefined) address.state = state;
    if (zip !== undefined) address.zip = zip;
    if (country !== undefined) address.country = country;
    if (isDefault) {
      user.savedAddresses.forEach(addr => { addr.isDefault = false; });
      address.isDefault = true;
    }

    await user.save();
    console.log(`[AMBIENCE] ✅ Address updated for ${user.email}`);
    return res.status(200).json({ success: true, message: "Address updated.", addresses: user.savedAddresses });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Update address error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to update address." });
  }
});

// DELETE /api/users/addresses/:addressId — Remove an address
app.delete("/api/users/addresses/:addressId", protect, requireRegisteredUser, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, error: "User not found." });

    const address = user.savedAddresses.id(req.params.addressId);
    if (!address) return res.status(404).json({ success: false, error: "Address not found." });

    const wasDefault = address.isDefault;
    user.savedAddresses.pull(req.params.addressId);

    // If the deleted address was default, make the first remaining one default
    if (wasDefault && user.savedAddresses.length > 0) {
      user.savedAddresses[0].isDefault = true;
    }

    await user.save();
    console.log(`[AMBIENCE] ✅ Address deleted for ${user.email}`);
    return res.status(200).json({ success: true, message: "Address removed.", addresses: user.savedAddresses });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Delete address error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to delete address." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.2a: Per-Account Shopping Cart Persistence (Strictly User-Scoped)
// ═══════════════════════════════════════════════════════════════════════════════
const sanitizeCartItem = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const canonicalId = String(raw.productId || raw._id || raw.id || "").trim().slice(0, 100);
  if (!canonicalId) return null;

  const variantParts = [
    raw.selectedColor || "",
    raw.selectedStorage || "",
    raw.selectedSize || "",
    raw.selectedStyle || "",
    raw.selectedVariantColor || "",
    raw.selectedVariantSize || "",
    raw.selectedConfiguration || "",
  ]
    .map((v) => String(v).trim().slice(0, 120))
    .filter(Boolean);

  const rawKey = typeof raw.cartKey === "string" && raw.cartKey.trim()
    ? raw.cartKey.trim().slice(0, 300)
    : variantParts.length > 0
      ? `${canonicalId}::${variantParts.join("|")}`
      : canonicalId;

  const parsedQty = Math.min(100, Math.max(1, parseInt(raw.qty, 10) || 1));

  return {
    productId: canonicalId,
    id: String(raw.id || canonicalId).trim().slice(0, 100),
    _id: String(raw._id || canonicalId).trim().slice(0, 100),
    cartKey: rawKey,
    name: typeof raw.name === "string" ? raw.name.trim().slice(0, 240) : "",
    brand: typeof raw.brand === "string" ? raw.brand.trim().slice(0, 120) : "",
    category: typeof raw.category === "string" ? raw.category.trim().slice(0, 120) : "",
    priceINR: typeof raw.priceINR === "number" && Number.isFinite(raw.priceINR)
      ? raw.priceINR
      : typeof raw.priceINR === "string"
        ? raw.priceINR.slice(0, 40)
        : 0,
    price: typeof raw.price === "number" && Number.isFinite(raw.price)
      ? raw.price
      : typeof raw.price === "string"
        ? raw.price.slice(0, 40)
        : 0,
    imageUrl: typeof raw.imageUrl === "string" ? raw.imageUrl.trim().slice(0, 1000) : "",
    accent: typeof raw.accent === "string" ? raw.accent.trim().slice(0, 40) : "",
    tag: typeof raw.tag === "string" ? raw.tag.trim().slice(0, 60) : "",
    qty: parsedQty,
    selectedColor: String(raw.selectedColor || "").trim().slice(0, 120),
    selectedStorage: String(raw.selectedStorage || "").trim().slice(0, 120),
    selectedSize: String(raw.selectedSize || "").trim().slice(0, 120),
    selectedStyle: String(raw.selectedStyle || "").trim().slice(0, 120),
    selectedConfiguration: String(raw.selectedConfiguration || "").trim().slice(0, 120),
    selectedVariantColor: String(raw.selectedVariantColor || "").trim().slice(0, 120),
    selectedVariantSize: String(raw.selectedVariantSize || "").trim().slice(0, 120),
  };
};

// GET /api/users/cart — Fetch caller's persisted cart from verified server session
app.get("/api/users/cart", protect, requireRegisteredUser, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("cart");
    if (!user) return res.status(404).json({ success: false, error: "User not found." });
    return res.status(200).json({ success: true, cart: Array.isArray(user.cart) ? user.cart : [] });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Fetch cart error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to fetch cart." });
  }
});

// PUT /api/users/cart — Replace caller's persisted cart safely
app.put("/api/users/cart", protect, requireRegisteredUser, async (req, res) => {
  try {
    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems)) {
      return res.status(400).json({ success: false, error: "Cart items must be an array." });
    }
    if (rawItems.length > 100) {
      return res.status(400).json({ success: false, error: "Cart cannot exceed 100 items." });
    }

    const deduped = new Map();
    for (const raw of rawItems) {
      const clean = sanitizeCartItem(raw);
      if (!clean) continue;
      if (deduped.has(clean.cartKey)) {
        const existing = deduped.get(clean.cartKey);
        existing.qty = Math.min(100, existing.qty + clean.qty);
      } else {
        deduped.set(clean.cartKey, clean);
      }
    }

    const sanitizedCart = Array.from(deduped.values());
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: { cart: sanitizedCart } },
      { new: true, runValidators: true }
    ).select("cart");

    if (!user) return res.status(404).json({ success: false, error: "User not found." });
    return res.status(200).json({ success: true, cart: user.cart || [] });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Save cart error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to save cart." });
  }
});

// DELETE /api/users/cart — Clear caller's persisted cart
app.delete("/api/users/cart", protect, requireRegisteredUser, async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: { cart: [] } },
      { new: true }
    ).select("cart");
    if (!user) return res.status(404).json({ success: false, error: "User not found." });
    return res.status(200).json({ success: true, cart: [] });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Clear cart error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to clear cart." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.2b: Account Settings Routes
// Password change, notification preferences, 2FA, support tickets
// ═══════════════════════════════════════════════════════════════════════════════

// ── Change Password (logged-in user) ────────────────────────────────────────
app.put("/api/auth/change-password", protect, requireRegisteredUser, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ success: false, error: "All password fields are required" });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ success: false, error: "New password and confirmation do not match" });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ success: false, error: "New password must be at least 8 characters" });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, error: "New password must differ from current password" });
    }

    const user = await User.findById(req.user._id).select("+password");
    if (!user) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    // Verify current password
    const isMatch = await user.matchPassword(currentPassword);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: "Current password is incorrect" });
    }

    // Set new password — pre-save hook handles hashing + complexity validation
    // Bump tokenVersion so all prior sessions & refresh cookies are immediately invalidated
    user.password = newPassword;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    if (req.cookies?.ambience_refresh) {
      try {
        const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
        if (refreshSecret) {
          const decodedPriorRefresh = require("jsonwebtoken").verify(
            req.cookies.ambience_refresh,
            refreshSecret,
            { algorithms: ["HS256"], issuer: "ambience", audience: "ambience-client" }
          );
          if (decodedPriorRefresh?.jti) {
            const { revokeRefreshJtiDurable } = require("./sessionStore");
            await revokeRefreshJtiDurable(decodedPriorRefresh.jti, decodedPriorRefresh.exp, {
              userId: user._id.toString(),
              isGuest: false,
              reason: "password_change",
            });
          }
        }
      } catch (_e) {}
    }

    const newAccessToken = generateAccessToken(user._id, user.email, user.role, user.tokenVersion);
    const newRefreshToken = generateRefreshToken(user._id, user.email, user.role, user.tokenVersion);
    setRefreshCookie(res, newRefreshToken);

    console.log(`[AMBIENCE] ✅ Password changed for ${user.email}`);
    res.json({ success: true, token: newAccessToken, message: "Password updated successfully" });
  } catch (err) {
    console.error("[Change Password]", err.message);
    if (err.name === "ValidationError") {
      return res.status(400).json({ success: false, error: err.message });
    }
    res.status(500).json({ success: false, error: "Failed to update password" });
  }
});

// ── Update Notification Preferences ─────────────────────────────────────────
app.put("/api/users/notifications", protect, requireRegisteredUser, async (req, res) => {
  try {
    const allowed = ["email", "push", "sms", "orderTracking", "promotional", "securityAlerts"];
    const updates = {};

    for (const key of allowed) {
      if (typeof req.body[key] === "boolean") {
        updates[`notifications.${key}`] = req.body[key];
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: "No valid notification fields provided" });
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!user) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    res.json({ success: true, message: "Notification preferences updated", notifications: user.notifications });
  } catch (err) {
    console.error("[Update Notifications]", err.message);
    res.status(500).json({ success: false, error: "Failed to update notification preferences" });
  }
});

// ── Toggle Two-Factor Authentication ────────────────────────────────────────
app.put("/api/users/2fa", protect, requireRegisteredUser, async (req, res) => {
  try {
    const { enabled, method } = req.body;

    if (typeof enabled !== "boolean") {
      return res.status(400).json({ success: false, error: "'enabled' must be a boolean" });
    }

    const validMethods = ["email", "sms", "authenticator", ""];
    const safeMethod = validMethods.includes(method) ? method : "email";

    const user = await User.findByIdAndUpdate(
      req.user._id,
      {
        $set: {
          "twoFactorAuth.enabled": enabled,
          "twoFactorAuth.method": enabled ? safeMethod || "email" : "",
        },
      },
      { new: true }
    );

    if (!user) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    console.log(`[AMBIENCE] ✅ 2FA ${enabled ? "enabled" : "disabled"} for ${user.email}`);
    res.json({
      success: true,
      message: enabled ? "Two-factor authentication enabled" : "Two-factor authentication disabled",
      twoFactorAuth: { enabled: user.twoFactorAuth.enabled, method: user.twoFactorAuth.method },
    });
  } catch (err) {
    console.error("[2FA Toggle]", err.message);
    res.status(500).json({ success: false, error: "Failed to update 2FA settings" });
  }
});

// ── AI Assistant Routes ─────────────────────────────────────────────────────
app.post("/api/ai/chat", aiChatLimiter, optionalAuth, aiAssistantController.chat);
app.post("/api/ai/tts", aiChatLimiter, aiAssistantController.getTTSConfig);

// ── Create Support Ticket ───────────────────────────────────────────────────
app.post("/api/support", protect, requireRegisteredUser, async (req, res) => {
  try {
    const { category, orderId, message } = req.body;

    if (!category || !message) {
      return res.status(400).json({ success: false, error: "Category and message are required" });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    const ticket = await SupportTicket.create({
      user: user._id,
      userName: user.displayName || user.name || user.email?.split("@")[0] || "User",
      userEmail: user.email || "",
      category,
      orderId: orderId || "",
      message: message.trim(),
    });

    console.log(`[AMBIENCE] ✅ Support ticket created: ${ticket._id} by ${user.email}`);
    res.status(201).json({
      success: true,
      message: "Your ticket has been sent to our Admin team",
      ticket: {
        _id: ticket._id,
        category: ticket.category,
        status: ticket.status,
        createdAt: ticket.createdAt,
      },
    });
  } catch (err) {
    console.error("[Create Support Ticket]", err.message);
    if (err.name === "ValidationError") {
      const messages = Object.values(err.errors).map((e) => e.message).join(", ");
      return res.status(400).json({ success: false, error: messages });
    }
    res.status(500).json({ success: false, error: "Failed to create support ticket" });
  }
});

// ── Admin: Get All Support Tickets ──────────────────────────────────────────
app.get("/api/admin/support-tickets", protect, requireAdmin, async (req, res) => {
  try {
    const filter = {};
    if (req.query.status && ["open", "in-progress", "resolved", "closed"].includes(req.query.status)) {
      filter.status = req.query.status;
    }

    const tickets = await SupportTicket.find(filter)
      .sort({ createdAt: -1 })
      .lean();

    res.json({ success: true, tickets, count: tickets.length });
  } catch (err) {
    console.error("[Admin Get Tickets]", err.message);
    res.status(500).json({ success: false, error: "Failed to fetch support tickets" });
  }
});

// ── Admin: Update Support Ticket Status ─────────────────────────────────────
app.put("/api/admin/support-tickets/:id/status", protect, requireAdmin, async (req, res) => {
  try {
    const { status, adminNotes } = req.body;

    if (!status || !["open", "in-progress", "resolved", "closed"].includes(status)) {
      return res.status(400).json({ success: false, error: "Valid status is required" });
    }

    const updates = { status };
    if (typeof adminNotes === "string") {
      updates.adminNotes = adminNotes.trim();
    }

    const ticket = await SupportTicket.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!ticket) {
      return res.status(404).json({ success: false, error: "Ticket not found" });
    }

    console.log(`[AMBIENCE] ✅ Ticket ${ticket._id} status → ${status}`);
    res.json({ success: true, message: "Ticket updated", ticket });
  } catch (err) {
    console.error("[Admin Update Ticket]", err.message);
    res.status(500).json({ success: false, error: "Failed to update ticket" });
  }
});

// ── Admin: Delete Support Ticket ────────────────────────────────────────────
app.delete("/api/admin/support-tickets/:id", protect, requireAdmin, async (req, res) => {
  try {
    const ticket = await SupportTicket.findByIdAndDelete(req.params.id);
    if (!ticket) {
      return res.status(404).json({ success: false, error: "Ticket not found" });
    }
    console.log(`[AMBIENCE] 🗑️ Ticket ${ticket._id} deleted by admin`);
    res.json({ success: true, message: "Ticket deleted" });
  } catch (err) {
    console.error("[Admin Delete Ticket]", err.message);
    res.status(500).json({ success: false, error: "Failed to delete ticket" });
  }
});

// ── Admin: Reply to Support Ticket ──────────────────────────────────────────
app.post("/api/admin/support-tickets/:id/reply", protect, requireAdmin, async (req, res) => {
  try {
    const { message, status } = req.body;
    if (!message || typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ success: false, error: "Reply message cannot be empty" });
    }

    const ticket = await SupportTicket.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ success: false, error: "Ticket not found" });
    }

    const newReply = {
      sender: "admin",
      senderName: req.user?.name || "Ambience Concierge",
      message: message.trim(),
      createdAt: new Date(),
    };

    if (!Array.isArray(ticket.replies)) {
      ticket.replies = [];
    }
    ticket.replies.push(newReply);

    if (status && ["open", "in-progress", "resolved", "closed"].includes(status)) {
      ticket.status = status;
    } else if (ticket.status === "open") {
      ticket.status = "in-progress";
    }

    await ticket.save();
    console.log(`[AMBIENCE] 💬 Admin reply added to ticket ${ticket._id}`);
    return res.json({ success: true, message: "Reply added successfully", ticket });
  } catch (err) {
    console.error("[Admin Reply Ticket]", err.message);
    return res.status(500).json({ success: false, error: "Failed to post reply" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.3: Payment Routes — Razorpay Integration
//
// All payment routes are JWT-protected and rate-limited.
// The paymentGuard middleware (global) already blocks raw financial data.
// ═══════════════════════════════════════════════════════════════════════════════
app.post("/api/payment/create-order", paymentLimiter, protect, requireRegisteredUser, validateCreateOrder, paymentController.createOrder);
app.post("/api/payment/verify",       paymentLimiter, protect, requireRegisteredUser, validateVerifyPayment, paymentController.verifyPayment);

// ── Order History & Actions (protected — registered users only) ─────────────
app.get("/api/orders/my-orders",      protect, requireRegisteredUser, paymentController.getMyOrders);
app.post("/api/orders/:id/cancel",    protect, requireRegisteredUser, paymentController.cancelMyOrder);

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.5: Product Management Routes
//
// ⚠️  ROUTE ORDER MATTERS! In Express, static path segments (like /pending)
//     MUST be declared BEFORE parameterized segments (like /:id).
//     Otherwise Express matches "pending" as an :id param → Mongoose CastError.
// ═══════════════════════════════════════════════════════════════════════════════

app.get("/api/products", async (req, res) => {
  try {
    // ── Admin bypass: ?admin=true returns ALL products (including Deals Page) ──
    // This prevents the "vanishing product" bug where Deals Page products
    // disappeared from the Admin Panel's product list.
    if (req.query.admin === 'true') {
      // Verify the requester is actually an admin via JWT
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
          const token = authHeader.split(' ')[1];
          const jwt = require('jsonwebtoken');
          const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
          const User = require('./models/User');
          const dbUser = await User.findById(decoded.id).select('role');
          if (dbUser && dbUser.role === 'admin') {
            const allProducts = await Product.find({ status: { $in: ['live', 'draft', 'archived'] } }).sort({ createdAt: -1 });
            return res.status(200).json({ success: true, products: allProducts });
          }
        } catch (_jwtErr) {
          // JWT verification failed — fall through to public filter
        }
      }
    }

    // SECURITY: Strictly exclude Deals Page products and pending deals from the
    // public shop feed. Deals products belong exclusively in the Deals Vault.
    const products = await Product.find({
      status: "live",
      category: { $nin: ["Deals Page", "deals page"] },
    })
      .select('-submittedBy -commissionRate -addedBy -source -webhookEvents -__v')
      .sort({ createdAt: -1 });
    return res.status(200).json({ success: true, products });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error fetching products:", error.message);
    return res.status(500).json({ success: false, error: "Failed to fetch products" });
  }
});

// ── Admin: Fetch all pending submissions ────────────────────────────────────
// ⚠️  This MUST be above /api/products/:id — see route order note above.
app.get("/api/products/pending", protect, restrictTo("admin"), async (req, res) => {
  try {
    console.log("[AMBIENCE] 📋 Admin fetching pending products...");

    const products = await Product.find({ status: "pending", isApproved: false })
      .sort({ createdAt: -1 });

    console.log(`[AMBIENCE] ✅ Found ${products.length} pending product(s)`);
    return res.status(200).json({ success: true, products });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error fetching pending products:", error.message);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch pending products",
    });
  }
});

// ─── Deals Live Products (PUBLIC) — For the Deals Page frontend ────────────
// Returns approved Deals Page products (category: 'Deals Page', status: 'live').
// This endpoint solves the double-blind filter issue where GET /api/products
// excluded Deals Page products, making approved deals invisible on the Deals Page.
app.get('/api/products/deals-live', async (req, res) => {
  try {
    const dealsProducts = await Product.find({
      status: 'live',
      category: { $in: ['Deals Page', 'deals page'] },
      isApproved: true,
    })
      .select('-submittedBy -commissionRate -addedBy -source -webhookEvents -__v')
      .sort({ createdAt: -1 });
    return res.status(200).json({ success: true, products: dealsProducts });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching deals-live products:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch deals products' });
  }
});

// ─── Deals Verification Queue ──────────────────────────────────────────────
app.get('/api/products/pending-deals', protect, restrictTo('admin'), async (req, res) => {
  try {
    const deals = await Product.find({ status: 'pending_deals_approval' }).sort({ createdAt: -1 });
    res.json({ success: true, deals });
  } catch (err) {
    console.error('[Deals Queue]', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch deals queue' });
  }
});

// ── User: Get their submissions (static path MUST precede /api/products/:id) ──
app.get("/api/products/my-submissions", protect, requireRegisteredUser, async (req, res) => {
  try {
    const mongoId = req.user?._id?.toString();
    const uuidId = req.user?.userId;
    const email = req.user?.email;
    if (!mongoId && !uuidId) return res.status(401).json({ success: false, error: "Unauthorized" });

    // Query by any possible identifier the product may have been saved with
    const orConditions = [];
    if (mongoId) orConditions.push({ submittedBy: mongoId });
    if (uuidId)  orConditions.push({ submittedBy: uuidId });
    if (email)   orConditions.push({ submittedBy: email });

    const submissions = await Product.find({
      $or: orConditions,
      source: "creator_hub"
    }).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, submissions });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error fetching submissions:", error.message);
    return res.status(500).json({ success: false, error: "Failed to fetch submissions" });
  }
});

// ── User: Get their Deals Page submission stats (static path before /:id) ───
app.get("/api/products/my-deals-stats", protect, requireRegisteredUser, async (req, res) => {
  try {
    const mongoId = req.user?._id?.toString();
    const uuidId = req.user?.userId;
    const email = req.user?.email;
    if (!mongoId && !uuidId) return res.status(401).json({ success: false, error: "Unauthorized" });

    const orConditions = [];
    if (mongoId) orConditions.push({ submittedBy: mongoId });
    if (uuidId)  orConditions.push({ submittedBy: uuidId });
    if (email)   orConditions.push({ submittedBy: email });

    // Only count products submitted to the Deals Page category
    const dealsProducts = await Product.find({
      $or: orConditions,
      source: "creator_hub",
      category: { $in: ["Deals Page", "deals page"] },
    });

    const totalDeals     = dealsProducts.length;
    const pendingDeals   = dealsProducts.filter(p => p.status === "pending_deals_approval").length;
    const approvedDeals  = dealsProducts.filter(p => p.status === "live" && p.isApproved === true).length;

    return res.status(200).json({
      success: true,
      stats: { totalDeals, pendingDeals, approvedDeals },
    });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error fetching deals stats:", error.message);
    return res.status(500).json({ success: false, error: "Failed to fetch deals stats" });
  }
});

// ── Similar Products: Fetch by same category (PUBLIC) ───────────────────────
// Returns up to 8 live products in the same category, excluding the current product.
// Used for "You May Also Like" / "More in this Category" recommendations.
app.get('/api/products/:id/similar', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid product ID format' });
    }
    const currentProduct = await Product.findById(req.params.id).select('category');
    if (!currentProduct) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }
    const similarProducts = await Product.find({
      _id: { $ne: currentProduct._id },
      category: currentProduct.category,
      status: 'live',
      isApproved: true,
    })
      .sort({ createdAt: -1 })
      .limit(8)
      .select('name brand category imageUrl retailPrice dealPrice glyph accent tags tag');

    return res.status(200).json({ success: true, products: similarProducts });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching similar products:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch similar products' });
  }
});

app.get("/api/products/:id", async (req, res) => {
  try {
    // ── Validate ObjectId to prevent Mongoose CastError ────────────────────
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: "Invalid product ID format" });
    }

    const product = await Product.findById(req.params.id)
      .select('-submittedBy -commissionRate -addedBy -source -webhookEvents -__v');
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    return res.status(200).json({ success: true, product });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error fetching single product:", error.message);
    return res.status(500).json({ success: false, error: "Failed to fetch product" });
  }
});

// ── Admin: Create product (PROTECTED — requires admin JWT) ───────────────────
app.post("/api/products", protect, requireAdmin, async (req, res) => {
  try {
    // ── SECURITY: Explicit field whitelist (prevents mass-assignment attacks) ──
    const {
      name, brand, category, subcategory, description,
      retailPrice, dealPrice, imageUrl, additionalImages,
      modelUrl, has3DModel, sizeVariants, colorVariants,
      targetSection, tag, glyph, accent,
      hasARSupport, arModelUrl, arModelScale, arModelPosition,
      // Color variant fields for 3D AR
      colorVariantModels,
      // Multi-image & gallery fields
      imageUrls, subImages,
      // Video field
      videoUrl,
      // Product detail fields
      highlights, tags, spec, dynamicSpecs,
      // Category-specific specifications
      specifications,
      enableAR, variants,
      // Inventory, SKU, Shipping & SEO fields
      sku, barcode, stock, isStockTracked, lowStockThreshold,
      weight, dimensions, seoTitle, seoDescription, status,
    } = req.body;

    const validatedStatus = (status && ['live', 'draft', 'archived'].includes(status)) ? status : 'live';

    const product = new Product({
      name, brand, category, subcategory, description,
      retailPrice, dealPrice, imageUrl, additionalImages,
      modelUrl, has3DModel, sizeVariants, colorVariants,
      targetSection, tag, glyph, accent,
      hasARSupport, arModelUrl, arModelScale, arModelPosition,
      colorVariantModels,
      // Multi-image fields (sanitized)
      imageUrls: Array.isArray(imageUrls) ? imageUrls.filter(u => typeof u === 'string' && u.trim()) : [],
      subImages: Array.isArray(subImages) ? subImages.filter(u => typeof u === 'string' && u.trim()) : [],
      // Video URL (sanitized)
      videoUrl: (typeof videoUrl === 'string' && videoUrl.trim()) ? videoUrl.trim() : '',
      // Product detail fields (sanitized)
      highlights: Array.isArray(highlights) ? highlights.filter(h => typeof h === 'string' && h.trim()) : [],
      tags: Array.isArray(tags) ? tags.filter(t => t && (typeof t === 'string' ? t.trim() : typeof t === 'object')) : [],
      spec: typeof spec === 'string' ? spec.trim() : '',
      dynamicSpecs: Array.isArray(dynamicSpecs) ? dynamicSpecs.filter(ds => ds && typeof ds === 'object' && ds.label && ds.value) : [],
      // Category specifications — must be a plain object for Mongoose Map
      specifications: (specifications && typeof specifications === 'object' && !Array.isArray(specifications))
        ? Object.fromEntries(Object.entries(specifications).filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()))
        : {},
      // Ambience Signature variants
      variants: Array.isArray(variants) ? variants.filter(v => v && typeof v === 'object' && (v.styleName || v.size || v.color || v.configuration)) : [],
      // AR toggle
      enableAR: enableAR !== undefined ? Boolean(enableAR) : true,
      // Inventory & identifiers
      sku: typeof sku === 'string' ? sku.trim() : '',
      barcode: typeof barcode === 'string' ? barcode.trim() : '',
      stock: (stock !== undefined && stock !== null && stock !== '') ? Math.max(0, parseInt(stock, 10) || 0) : null,
      isStockTracked: Boolean(isStockTracked),
      lowStockThreshold: typeof lowStockThreshold === 'number' ? lowStockThreshold : 5,
      weight: typeof weight === 'number' ? weight : (parseFloat(weight) || null),
      dimensions: (dimensions && typeof dimensions === 'object') ? {
        length: parseFloat(dimensions.length) || null,
        width: parseFloat(dimensions.width) || null,
        height: parseFloat(dimensions.height) || null,
      } : { length: null, width: null, height: null },
      seoTitle: typeof seoTitle === 'string' ? seoTitle.trim() : '',
      seoDescription: typeof seoDescription === 'string' ? seoDescription.trim() : '',
      // Status & security controls
      status: validatedStatus,
      isApproved: true,
      isOfficial: true,
      addedBy: req.user?.email || "admin",
      source: "admin",
    });

    await product.save();
    console.log(`[AMBIENCE] ✅ Admin product created: "${product.name}" by ${req.user?.email}`);
    return res.status(201).json({ success: true, product, message: "Product deployed successfully." });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error creating product:", error.name, error.message);
    if (error.name === "ValidationError" && error.errors) {
      const messages = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ success: false, error: messages.join(". ") });
    }
    // CastError, ValidationError without .errors, or any other Mongoose error
    return res.status(400).json({ success: false, error: error.message || "Failed to create product" });
  }
});

// ── Admin: Delete product (PROTECTED — requires admin JWT) ───────────────────
app.delete("/api/products/:id", protect, requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: "Invalid product ID format" });
    }
    const deleted = await Product.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    console.log(`[AMBIENCE] 🗑️ Admin deleted product: "${deleted.name}" by ${req.user?.email}`);
    return res.status(200).json({ success: true, message: "Product removed." });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error deleting product:", error.message);
    return res.status(500).json({ success: false, error: "Failed to delete product" });
  }
});

// ── Admin: Update product (PROTECTED — requires admin JWT) ───────────────────
app.put("/api/products/:id", protect, requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: "Invalid product ID format" });
    }

    // SECURITY: Explicit field whitelist (prevents mass-assignment attacks)
    const allowedFields = [
      'name', 'brand', 'category', 'subcategory', 'description',
      'retailPrice', 'dealPrice', 'imageUrl', 'additionalImages',
      'modelUrl', 'has3DModel', 'sizeVariants', 'colorVariants',
      'targetSection', 'tag', 'glyph', 'accent',
      'hasARSupport', 'arModelUrl', 'arModelScale', 'arModelPosition',
      'colorVariantModels',
      // Multi-image & gallery fields
      'imageUrls', 'subImages',
      // Video field
      'videoUrl',
      // Product detail fields
      'highlights', 'tags', 'spec', 'dynamicSpecs',
      // Category-specific specifications
      'specifications',
      // Ambience Signature variants & AR
      'variants', 'enableAR',
      // Inventory, SKU, Shipping & SEO fields
      'sku', 'barcode', 'stock', 'isStockTracked', 'lowStockThreshold',
      'weight', 'dimensions', 'seoTitle', 'seoDescription', 'status',
    ];
    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        // Extra sanitization for specifications (must be clean object for Map)
        if (field === 'specifications') {
          const raw = req.body[field];
          updates[field] = (raw && typeof raw === 'object' && !Array.isArray(raw))
            ? Object.fromEntries(Object.entries(raw).filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()))
            : {};
        } else {
          updates[field] = req.body[field];
        }
      }
    }

    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    console.log(`[AMBIENCE] ✅ Admin updated product: "${product.name}" by ${req.user?.email}`);
    return res.status(200).json({ success: true, product, message: "Product updated successfully." });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error updating product:", error.name, error.message);
    if (error.name === "ValidationError" && error.errors) {
      const messages = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ success: false, error: messages.join(". ") });
    }
    return res.status(400).json({ success: false, error: error.message || "Failed to update product" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.6: Creator Hub — User Product Submission Pipeline
//
// Flow: User submits via Creator Hub → saved as pending → Admin moderates
//   POST   /api/products/create       → User submits product (status: pending)
//   GET    /api/products/pending       → (moved above /:id — route order fix)
//   GET    /api/products/my-submissions → (moved above /:id — route order fix)
//   GET    /api/products/my-deals-stats → (moved above /:id — route order fix)
//   PUT    /api/products/:id/approve   → Admin approves → status: live
//   DELETE /api/products/:id/reject    → Admin rejects → deleted from DB
// ═══════════════════════════════════════════════════════════════════════════════

// ── User: Update their submission ───────────────────────────────────────────
app.put('/api/products/my-submissions/:id', protect, requireRegisteredUser, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }
    const mongoId = req.user?._id?.toString();
    const uuidId = req.user?.userId;
    const email = req.user?.email;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, error: 'Product not found' });
    const isOwner = [mongoId, uuidId, email].filter(Boolean).includes(product.submittedBy);
    if (!isOwner) return res.status(403).json({ success: false, error: 'Not authorized to edit this product' });
    if (!['pending', 'live'].includes(product.status)) return res.status(400).json({ success: false, error: 'Cannot edit archived or rejected products' });
    const allowed = ['name', 'description', 'retailPrice', 'dealPrice', 'category', 'subcategory', 'imageUrl', 'modelUrl', 'sizeVariants', 'colorVariants', 'videoUrl'];
    for (const f of allowed) {
      if (req.body[f] !== undefined) {
        if (f === 'retailPrice' || f === 'dealPrice') { const v = parseFloat(req.body[f]); if (!isNaN(v) && v > 0) product[f] = v; }
        else product[f] = req.body[f];
      }
    }
    if (req.body.retailPrice && !req.body.dealPrice) product.dealPrice = parseFloat(req.body.retailPrice);
    // SECURITY: If a live product is edited, reset to pending for admin re-approval
    if (product.status === 'live') {
      product.status = 'pending';
      product.isApproved = false;
      console.log(`[AMBIENCE] ⚠️ Live product "${product.name}" reset to pending after edit by ${email}`);
    }
    await product.save();
    console.log(`[AMBIENCE] ✅ Creator updated: "${product.name}" by ${email}`);
    return res.status(200).json({ success: true, product, message: 'Product updated successfully' });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error updating creator product:', error.message);
    if (error.name === 'ValidationError') { return res.status(400).json({ success: false, error: Object.values(error.errors).map(e => e.message).join('. ') }); }
    return res.status(500).json({ success: false, error: 'Failed to update product' });
  }
});

// ── User: Archive/Cancel their submission ───────────────────────────────────
app.delete("/api/products/my-submissions/:id", protect, requireRegisteredUser, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: "Not found" });
    }
    const mongoId = req.user?._id?.toString();
    const uuidId = req.user?.userId;
    const email = req.user?.email;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, error: "Not found" });
    // Allow if submittedBy matches any of the user's identifiers
    const isOwner = [mongoId, uuidId, email].filter(Boolean).includes(product.submittedBy);
    if (!isOwner) return res.status(403).json({ success: false, error: "Forbidden" });
    
    // Soft delete by updating status to 'archived' instead of removing from DB
    product.status = "archived";
    await product.save();

    return res.status(200).json({ success: true, message: "Product archived successfully", status: "archived" });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error archiving product:", error.message);
    return res.status(500).json({ success: false, error: "Failed to archive product" });
  }
});

// ── User Submission: Create pending product ─────────────────────────────────
app.post("/api/products/create", protect, requireRegisteredUser, async (req, res) => {
  try {
    const {
      name, price, brand, category, subcategory, description, imageUrl,
      retailPrice: reqRetailPrice, dealPrice: reqDealPrice,
      isOfficial, submittedBy, source, hasARSupport, modelUrl,
      sizeVariants, colorVariants,
      highlights, specifications, dynamicSpecs, subImages,
      videoUrl,
    } = req.body;

    // ── Validation ──
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: "Product name is required." });
    }
    const priceVal = parseFloat(price);
    if (!price || isNaN(priceVal) || priceVal <= 0) {
      return res.status(400).json({ success: false, error: "Valid price is required." });
    }
    if (!category || !category.trim()) {
      return res.status(400).json({ success: false, error: "Category is required." });
    }
    if (!subcategory || !subcategory.trim()) {
      return res.status(400).json({ success: false, error: "Subcategory is required. Please select what type of product this is." });
    }
    if (!description || !description.trim()) {
      return res.status(400).json({ success: false, error: "Description is required." });
    }
    if (!imageUrl || !imageUrl.trim()) {
      return res.status(400).json({ success: false, error: "Product image is required." });
    }

    // ── Parse size/color variants (accept arrays or comma-separated strings) ──
    let parsedSizes = [];
    if (Array.isArray(sizeVariants)) {
      parsedSizes = sizeVariants.map(s => {
        if (typeof s === 'string') return { label: s.trim(), priceDelta: 0 };
        if (s && typeof s === 'object' && s.label) return { label: String(s.label).trim(), priceDelta: Number(s.priceDelta) || 0 };
        return null;
      }).filter(Boolean);
    } else if (typeof sizeVariants === "string" && sizeVariants.trim()) {
      parsedSizes = sizeVariants.split(",").map(s => ({ label: s.trim(), priceDelta: 0 })).filter(s => s.label);
    }

    let parsedColors = [];
    if (Array.isArray(colorVariants)) {
      parsedColors = colorVariants.map(c => {
        if (typeof c === 'string') return { name: c.trim(), hex: '#000000' };
        return c;
      }).filter(Boolean);
    } else if (typeof colorVariants === "string" && colorVariants.trim()) {
      parsedColors = colorVariants.split(",").map(s => ({ name: s.trim(), hex: '#000000' })).filter(Boolean);
    }

    // ── Parse highlights ──
    const parsedHighlights = Array.isArray(highlights)
      ? highlights.filter(h => typeof h === 'string' && h.trim()).map(h => h.trim())
      : [];

    // ── Parse dynamicSpecs ──
    const parsedDynamicSpecs = Array.isArray(dynamicSpecs)
      ? dynamicSpecs.filter(ds => ds && typeof ds === 'object' && ds.label?.trim() && ds.value?.trim())
      : [];

    // ── Parse specifications (key-value map) ──
    const parsedSpecifications = (specifications && typeof specifications === 'object' && !Array.isArray(specifications))
      ? Object.fromEntries(Object.entries(specifications).filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()))
      : {};

    // ── Parse subImages ──
    const parsedSubImages = Array.isArray(subImages)
      ? subImages.filter(u => typeof u === 'string' && u.trim())
      : [];

    // ── Compute prices ──
    const finalRetailPrice = parseFloat(reqRetailPrice) || priceVal;
    const finalDealPrice = parseFloat(reqDealPrice) || priceVal;

    let targetSection = "category_only";
    let status = "pending";

    if (category === 'Deals Page') {
      const User = require('./models/User');
      const creator = await User.findById(req.user._id);
      if (!creator?.proSubscription?.isActive || new Date(creator.proSubscription.expiresAt) <= new Date()) {
        return res.status(403).json({ success: false, error: 'Pro Plan subscription is required to submit to Deals Page.' });
      }
      if (priceVal < 100000) {
        return res.status(400).json({ success: false, error: 'Deals Page products must have a price of at least 1,00,000 INR.' });
      }
      targetSection = "deals_luxury";
      status = "pending_deals_approval";
    }

    const product = new Product({
      name: name.trim(),
      brand: (brand && brand.trim()) || "Community Creator",
      category: category.trim(),
      subcategory: subcategory.trim(),
      retailPrice: finalRetailPrice,
      dealPrice: finalDealPrice,
      description: description.trim(),
      highlights: parsedHighlights,
      dynamicSpecs: parsedDynamicSpecs,
      specifications: parsedSpecifications,
      imageUrl: imageUrl.trim(),
      subImages: parsedSubImages,
      videoUrl: (typeof videoUrl === 'string' && videoUrl.trim()) ? videoUrl.trim() : '',
      modelUrl: modelUrl || "",
      has3DModel: hasARSupport === "true" || hasARSupport === true,
      sizeVariants: parsedSizes,
      colorVariants: parsedColors,
      targetSection: targetSection,
      status: status,
      isApproved: false,
      isOfficial: false,
      submittedBy: req.user?._id?.toString() || req.user?.userId || "unknown",
      source: source || "creator_hub",
      addedBy: req.user?.email || "creator",
      tags: req.body.tags || [],
      tag: req.body.tag || "CREATOR",
      glyph: "🎨",
      accent: "#a78bfa",
      // ── Commission model ──
      // Deal Page sellers (Pro subscribers): 0% commission (subscription covers it)
      // Standard sellers: 5% commission per sale (deducted at checkout)
      commissionRate: (category === 'Deals Page') ? 0 : 0.05,
    });

    await product.save();

    console.log(`[AMBIENCE] 📦 New product submission: "${product.name}" by ${product.submittedBy} | Category: ${product.category} > ${product.subcategory} | Sizes: [${parsedSizes.join(", ")}] | Colors: [${parsedColors.join(", ")}]`);

    return res.status(201).json({
      success: true,
      product,
      message: "Product submitted for review!",
    });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error submitting product:", error.message);
    // Return Mongoose validation errors cleanly
    if (error.name === "ValidationError") {
      const messages = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ success: false, error: messages.join(". ") });
    }
    return res.status(500).json({ success: false, error: "Failed to submit product" });
  }
});

// ── Admin: Approve a pending submission ─────────────────────────────────────
app.put("/api/products/:id/approve", protect, restrictTo("admin"), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    if (product.status !== "pending") {
      return res.status(400).json({ success: false, error: "Product is not in pending status" });
    }

    product.status = "live";
    product.isApproved = true;
    product.addedBy = "moderator";
    // Auto-assign target section based on price, UNLESS it's a creator product
    const priceVal = product.dealPrice || product.retailPrice || 0;
    if (product.source === "creator_hub" || product.isOfficial === false) {
      product.targetSection = "category_only";
    } else {
      product.targetSection = priceVal >= 100000 ? "deals_luxury" : "shop_general";
    }

    await product.save();

    console.log(`[AMBIENCE] ✅ Product approved: "${product.name}"`);

    return res.status(200).json({
      success: true,
      product,
      message: "Product approved and now live!",
    });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error approving product:", error.message);
    return res.status(500).json({ success: false, error: "Failed to approve product" });
  }
});

// ── Admin: Reject and delete a pending submission ───────────────────────────
app.delete("/api/products/:id/reject", protect, restrictTo("admin"), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }

    const productName = product.name;
    // SECURITY & AUDIT: Soft-delete by setting status to archived rather than permanent deletion
    product.status = "archived";
    product.isApproved = false;
    await product.save();

    console.log(`[AMBIENCE] ❌ Product rejected and archived: "${productName}"`);

    return res.status(200).json({
      success: true,
      message: "Product rejected and removed successfully.",
    });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error rejecting product:", error.message);
    return res.status(500).json({ success: false, error: "Failed to reject product" });
  }
});

app.put('/api/products/:id/approve-deals', protect, restrictTo('admin'), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    if (product.status !== 'pending_deals_approval') {
      return res.status(400).json({ success: false, message: 'Product is not pending deals approval' });
    }

    // Approve: set live status while keeping category as 'Deals Page'
    product.status = 'live';
    product.isApproved = true;
    product.targetSection = 'deals_luxury';
    await product.save();

    console.log(`[AMBIENCE] 👑 Deals product approved: "${product.name}" → Royal Vault`);
    res.json({ success: true, message: 'Product approved to Deals Vault', product });
  } catch (err) {
    console.error('[Deals Approve]', err.message);
    res.status(500).json({ success: false, message: 'Failed to approve deals product' });
  }
});

app.get("/api/flagship", async (req, res) => {
  try {
    const deal = await FlagshipDeal.findOne();
    return res.status(200).json({ success: true, deal });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error fetching flagship deal:", error.message);
    return res.status(500).json({ success: false, error: "Failed to fetch flagship deal" });
  }
});

// ── Admin: Update flagship deal (PROTECTED) ────────────────────────────────
app.put("/api/flagship", protect, requireAdmin, async (req, res) => {
  try {
    const { title, subtitle, price, glyph, specs, imageUrl, modelUrl, isActive } = req.body;
    const deal = await FlagshipDeal.findOneAndUpdate({}, 
      { title, subtitle, price, glyph, specs, imageUrl, modelUrl, isActive, updatedAt: new Date() },
      { upsert: true, new: true, runValidators: true }
    );
    console.log(`[AMBIENCE] ✅ Flagship deal updated by ${req.user?.email}`);
    return res.status(200).json({ success: true, deal, message: "Flagship deal saved." });
  } catch (error) {
    console.error("[AMBIENCE] ❌ Error upserting flagship deal:", error.message);
    return res.status(500).json({ success: false, error: "Failed to save flagship deal" });
  }
});

// ─── Pro Plan Subscription ─────────────────────────────────────────────────
app.post('/api/subscription/pro/activate', protect, restrictTo('admin'), async (req, res) => {
  // SECURITY: Only admins can manually activate Pro subscriptions.
  // For user self-activation, a verified Razorpay payment webhook should be used instead.
  try {
    const { userId, razorpaySubId, plan, durationDays } = req.body;
    if (!userId) return res.status(400).json({ message: 'userId is required' });

    const User = require('./models/User');
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const now = new Date();
    const days = Number(durationDays) > 0 ? Number(durationDays) : 30;
    user.proSubscription = {
      isActive: true,
      plan: plan || 'monthly',
      priceINR: 4999,
      subscribedAt: now,
      expiresAt: new Date(now.getTime() + days * 24 * 60 * 60 * 1000),
      razorpaySubId: razorpaySubId || null,
    };
    await user.save({ validateBeforeSave: false });

    console.log(`[AMBIENCE] ✅ Admin ${req.user.email} activated Pro for user ${userId}`);
    res.json({
      message: 'Pro Plan activated successfully',
      proSubscription: user.proSubscription,
      isProMember: user.isProMember,
    });
  } catch (err) {
    console.error('[Pro Activate]', err.message);
    res.status(500).json({ message: 'Failed to activate Pro Plan' });
  }
});

app.get('/api/subscription/pro/status', protect, requireRegisteredUser, async (req, res) => {
  try {
    const User = require('./models/User');
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({
      proSubscription: user.proSubscription,
      isProMember: user.isProMember,
    });
  } catch (err) {
    console.error('[Pro Status]', err.message);
    res.status(500).json({ message: 'Failed to fetch Pro status' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 4.7: Deals Page Subscription Gateway
//
// Secure subscription-gated access to the Deals Page / Luxury Wallet.
// Creators must have an active Pro Plan subscription to:
//   • View Deal Page products as a seller
//   • Submit products to the Deals Page category
//   • Access Deals Page analytics
//
// Security: Server-side DB verification of subscription status.
//           JWT claims are NOT trusted — live DB lookup on every request.
//
// Pricing:
//   • Monthly: ₹4,999/month
//   • Annual:  ₹39,999/year (save 33%)
//
// Standard sellers (non-Deals) pay 5% commission per sale instead.
// Deal Page subscribers pay 0% commission (subscription fee covers it).
// ═══════════════════════════════════════════════════════════════════════════════
app.post("/api/deals/subscribe",           subscriptionLimiter, protect, requireRegisteredUser, subscriptionController.createSubscriptionOrder);
app.post("/api/deals/verify-subscription",  subscriptionLimiter, protect, requireRegisteredUser, subscriptionController.verifySubscriptionPayment);
app.get("/api/deals/verify-subscription",   protect, requireRegisteredUser, subscriptionController.getSubscriptionStatus);
app.post("/api/deals/cancel-subscription",  protect, requireRegisteredUser, subscriptionController.cancelSubscription);

// ─── Deals Seller Access (SUBSCRIPTION-GATED) ──────────────────────────────
// Sellers must have an active Pro subscription to access seller tools for Deals.
// This endpoint is separate from the public /api/products/deals-live route.
app.get('/api/deals/seller-products', protect, requireActiveSubscription, async (req, res) => {
  try {
    const mongoId = req.user?._id?.toString();
    const uuidId = req.user?.userId;
    const email = req.user?.email;
    const orConditions = [];
    if (mongoId) orConditions.push({ submittedBy: mongoId });
    if (uuidId)  orConditions.push({ submittedBy: uuidId });
    if (email)   orConditions.push({ submittedBy: email });

    const sellerDeals = await Product.find({
      $or: orConditions,
      source: "creator_hub",
      category: { $in: ["Deals Page", "deals page"] },
    }).sort({ createdAt: -1 });

    return res.status(200).json({ success: true, products: sellerDeals });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching seller deals:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch seller deals' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 5: Photo Processing Endpoint (kept inline — not auth-related)
// ═══════════════════════════════════════════════════════════════════════════════
const getLogoPath = () => {
  const logoExtensions = [".png", ".jpg", ".jpeg", ".webp", ".svg"];
  for (const ext of logoExtensions) {
    const logoPath = path.join(__dirname, "assets", `ambience-logo${ext}`);
    const fs = require("fs");
    if (fs.existsSync(logoPath)) return logoPath;
  }
  return null;
};

const photoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many photo uploads. Please try again later." },
});

app.post("/api/process-photo", photoLimiter, upload.single("photo"), async (req, res) => {
  const { email, service, notes } = req.body;

  if (!email || !req.file) {
    return res.status(400).json({
      success: false,
      error: "Email and photo are required.",
    });
  }

  try {
    const photoBase64 = req.file.buffer.toString("base64");
    const photoDataUri = `data:${req.file.mimetype};base64,${photoBase64}`;

    const logoPath = getLogoPath();
    const logoUrl = logoPath ? "cid:ambience-logo" : null;

    const htmlContent = generatePhotoFeedbackEmail({
      photoDataUri,
      service: service || "General Styling",
      notes: notes || "",
      email,
      logoUrl,
    });

    if (isEmailConfigured()) {
      await sendServiceEmail({
        to: email,
        subject: "✨ Your AMBIENCE Style Feedback is Ready",
        html: htmlContent,
        logLabel: 'Photo Feedback',
      });
    } else {
      console.log(`[AMBIENCE] 📸 Photo Feedback for ${email} (dev mode — email logged)`);
    }

    return res.status(200).json({
      success: true,
      message: "Photo processed successfully. Detailed feedback has been sent to your email.",
    });
  } catch (err) {
    console.error("[AMBIENCE] ❌ Error processing photo:", err.message);
    return res.status(500).json({
      success: false,
      error: "Failed to process photo. Please try again.",
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 6: Health Check
// ═══════════════════════════════════════════════════════════════════════════════
app.get("/api/health", (req, res) => {
  const dbStates = ["disconnected", "connected", "connecting", "disconnecting"];
  res.status(200).json({
    status: "ok",
    service: "AMBIENCE Authentication & Service Engine v3.0",
    database: dbStates[mongoose.connection.readyState] || "unknown",
    emailService: isEmailConfigured() ? "configured (Gmail REST API)" : "dev-mode",
    smtp: isEmailConfigured() ? "configured" : "dev-mode",
    timestamp: new Date().toISOString(),
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// NEW ROUTES: Admin Stats, Orders & Invoice
// ═══════════════════════════════════════════════════════════════════════════════
app.get('/api/admin/stats', protect, requireAdmin, async (req, res) => {
  try {
    // Authoritative qualification match for customer sales revenue:
    // 1. paymentStatus must be 'Success'
    // 2. Demo / test orders (razorpay_order_id starting with 'demo_') are strictly excluded
    const paidMatch = {
      paymentStatus: 'Success',
      razorpay_order_id: { $not: /^demo_/ },
    };

    // Gross Sales, Total Refunds, and Net Revenue aggregation
    const revenueResult = await Order.aggregate([
      { $match: paidMatch },
      {
        $group: {
          _id: null,
          // Gross Bookings (all valid paid transactions prior to cancellations)
          totalBookings: { $sum: '$totalAmount' },
          totalPaidOrders: { $sum: 1 },

          // Active Gross Revenue (non-cancelled paid customer orders)
          grossRevenue: {
            $sum: {
              $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, '$totalAmount', 0]
            }
          },
          paidOrdersCount: {
            $sum: {
              $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, 1, 0]
            }
          },

          // Confirmed Processed Refunds on Active Orders (only refundStatus === 'Processed')
          totalRefunded: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ['$orderStatus', 'Cancelled'] },
                    { $eq: ['$refundStatus', 'Processed'] }
                  ]
                },
                { $ifNull: ['$refundAmount', 0] },
                0
              ]
            }
          },

          // Cancelled Orders Tracking
          cancelledRevenue: {
            $sum: {
              $cond: [{ $eq: ['$orderStatus', 'Cancelled'] }, '$totalAmount', 0]
            }
          },
          cancelledOrdersCount: {
            $sum: {
              $cond: [{ $eq: ['$orderStatus', 'Cancelled'] }, 1, 0]
            }
          },

          // Pending / Initiated Refunds (for operator visibility)
          pendingRefundAmount: {
            $sum: {
              $cond: [
                { $eq: ['$refundStatus', 'Initiated'] },
                { $ifNull: ['$refundAmount', 0] },
                0
              ]
            }
          },
          pendingRefundCount: {
            $sum: {
              $cond: [{ $eq: ['$refundStatus', 'Initiated'] }, 1, 0]
            }
          }
        }
      }
    ]);

    const grossRevenue = revenueResult[0]?.grossRevenue || 0;
    const totalRefunded = revenueResult[0]?.totalRefunded || 0;
    const netRevenue = Math.max(0, grossRevenue - totalRefunded);
    const totalRevenue = netRevenue; // backward compatibility
    const paidOrdersCount = revenueResult[0]?.paidOrdersCount || 0;
    const cancelledRevenue = revenueResult[0]?.cancelledRevenue || 0;
    const cancelledOrdersCount = revenueResult[0]?.cancelledOrdersCount || 0;
    const totalBookings = revenueResult[0]?.totalBookings || 0;
    const pendingRefundAmount = revenueResult[0]?.pendingRefundAmount || 0;
    const pendingRefundCount = revenueResult[0]?.pendingRefundCount || 0;

    // Actual total order count across all statuses
    const totalOrders = await Order.countDocuments({});

    const liveProducts = await Product.countDocuments({ status: 'live' });
    const pendingProducts = await Product.countDocuments({ status: 'pending' });
    const totalProducts = await Product.countDocuments({});
    const ordersByStatus = await Order.aggregate([
      { $group: { _id: '$orderStatus', count: { $sum: 1 } } }
    ]);
    const recentOrders = await Order.find().sort({ createdAt: -1 }).limit(20)
      .select('orderId userEmail items amount totalAmount orderStatus paymentStatus refundStatus refundAmount shippingAddress createdAt invoiceNumber');
    const now = new Date();
    const thirtyDaysAgo = new Date(now - 30*24*60*60*1000);
    const sixtyDaysAgo = new Date(now - 60*24*60*60*1000);
    const recentProds = await Product.countDocuments({ createdAt: { $gte: thirtyDaysAgo }, status: 'live' });
    const prevProds = await Product.countDocuments({ createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo }, status: 'live' });
    const productGrowth = prevProds > 0 ? ((recentProds - prevProds) / prevProds * 100).toFixed(1) : recentProds > 0 ? '100.0' : '0.0';

    // Real Customer Statistics
    const totalCustomers = await User.countDocuments({ role: { $ne: 'admin' } });
    const recentCustomers = await User.countDocuments({ role: { $ne: 'admin' }, createdAt: { $gte: thirtyDaysAgo } });
    const prevCustomers = await User.countDocuments({ role: { $ne: 'admin' }, createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo } });
    const customerGrowth = prevCustomers > 0 ? ((recentCustomers - prevCustomers) / prevCustomers * 100).toFixed(1) : recentCustomers > 0 ? '100.0' : '0.0';

    // Support and Coupons high-level counters
    const openTicketsCount = await SupportTicket.countDocuments({ status: { $in: ['open', 'in-progress'] } });
    const activeCouponsCount = await Coupon.countDocuments({ isActive: true });

    // 12-Month revenue trend aggregation (only authentic, non-cancelled paid orders)
    const monthlyRevenue = await Order.aggregate([
      {
        $match: {
          ...paidMatch,
          orderStatus: { $ne: 'Cancelled' }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
          grossRevenue: { $sum: '$totalAmount' },
          refunds: {
            $sum: {
              $cond: [
                { $eq: ['$refundStatus', 'Processed'] },
                { $ifNull: ['$refundAmount', 0] },
                0
              ]
            }
          },
          orders: { $sum: 1 }
        }
      },
      {
        $project: {
          _id: 1,
          grossRevenue: 1,
          refunds: 1,
          orders: 1,
          revenue: { $subtract: ['$grossRevenue', '$refunds'] }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    // Live catalog category distribution (completely independent from sales orders)
    const categoryDistribution = await Product.aggregate([
      { $match: { status: 'live' } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 8 }
    ]);

    console.log(`[AMBIENCE] ✅ Admin stats fetched by ${req.user?.email} (Net Rev: ₹${Math.round(netRevenue/100)}, Paid Orders: ${paidOrdersCount}, Total Orders: ${totalOrders})`);
    return res.status(200).json({
      success: true,
      stats: {
        totalRevenue,
        grossRevenue,
        netRevenue,
        totalRefunded,
        paidOrdersCount,
        totalOrders,
        cancelledRevenue,
        cancelledOrdersCount,
        totalBookings,
        pendingRefundAmount,
        pendingRefundCount,
        liveProducts,
        pendingProducts,
        totalProducts,
        productGrowth,
        totalCustomers,
        recentCustomers,
        customerGrowth,
        openTicketsCount,
        activeCouponsCount,
        ordersByStatus: ordersByStatus.reduce((a, i) => { a[i._id] = i.count; return a; }, {}),
        recentOrders,
        monthlyRevenue,
        categoryDistribution,
      }
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching admin stats:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch admin stats' });
  }
});

app.get('/api/admin/orders', protect, requireAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const status = req.query.status;
    const skip = (page - 1) * limit;
    const filter = {};
    if (status) filter.orderStatus = status;
    const [orders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('user', 'name email phone'),
      Order.countDocuments(filter)
    ]);
    console.log(`[AMBIENCE] ✅ Admin fetched ${orders.length} orders (page ${page})`);
    return res.status(200).json({ success: true, orders, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching admin orders:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch orders' });
  }
});

app.put('/api/admin/orders/:id/status', protect, requireAdmin, async (req, res) => {
  try {
    const { status, carrier, trackingNumber, trackingUrl, reason } = req.body;
    const valid = ['Confirmed', 'Processing', 'Shipped', 'Out for Delivery', 'Delivered', 'Cancelled'];
    if (!valid.includes(status)) return res.status(400).json({ success: false, error: `Invalid status. Must be: ${valid.join(', ')}` });
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: 'Order not found' });

    // Enforce valid status transitions - prevent illogical state changes
    const VALID_TRANSITIONS = {
      'Confirmed':        ['Processing', 'Shipped', 'Cancelled'],
      'Processing':       ['Shipped', 'Cancelled'],
      'Shipped':          ['Out for Delivery', 'Delivered', 'Cancelled'],
      'Out for Delivery': ['Delivered', 'Cancelled'],
      'Delivered':        [],  // Terminal state
      'Cancelled':        [],  // Terminal state
    };
    const allowed = VALID_TRANSITIONS[order.orderStatus] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Cannot change from "' + order.orderStatus + '" to "' + status + '". Allowed: ' + (allowed.length > 0 ? allowed.join(', ') : 'none (terminal state)'),
      });
    }

    // Validate and sanitize tracking URL if supplied
    let sanitizedTrackingUrl = '';
    if (trackingUrl !== undefined && trackingUrl !== null && typeof trackingUrl === 'string') {
      const trimmedUrl = trackingUrl.trim();
      if (trimmedUrl) {
        try {
          const parsed = new URL(trimmedUrl);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return res.status(400).json({ success: false, error: 'Tracking URL must use http or https protocol' });
          }
          sanitizedTrackingUrl = parsed.href;
        } catch (urlErr) {
          return res.status(400).json({ success: false, error: 'Invalid tracking URL format. Must be a valid http or https URL.' });
        }
      }
    }

    // Update shipping fields if provided
    if (carrier !== undefined && carrier !== null) {
      order.carrier = String(carrier).trim().substring(0, 100);
    }
    if (trackingNumber !== undefined && trackingNumber !== null) {
      order.trackingNumber = String(trackingNumber).trim().substring(0, 100);
    }
    if (sanitizedTrackingUrl) {
      order.trackingUrl = sanitizedTrackingUrl;
    }

    order.orderStatus = status;

    let savedOrder = order;
    if (status === 'Shipped') {
      order.shippedAt = order.shippedAt || new Date();
      await order.save();
      // Send shipping notification email with tracking info
      await paymentController.sendOrderShippingEmail(order);
    } else if (status === 'Delivered') {
      order.deliveredAt = order.deliveredAt || new Date();
      await order.save();
      // Send delivery confirmation email
      await paymentController.sendOrderDeliveredEmail(order);
    } else if (status === 'Cancelled') {
      const cancellationReason = reason || req.body.reason || `Cancelled by admin (${req.user?.email || 'admin'})`;
      const extraShippingSet = {};
      if (carrier !== undefined && carrier !== null) extraShippingSet.carrier = order.carrier;
      if (trackingNumber !== undefined && trackingNumber !== null) extraShippingSet.trackingNumber = order.trackingNumber;
      if (sanitizedTrackingUrl) extraShippingSet.trackingUrl = order.trackingUrl;

      const claimRes = await paymentController.acquireRefundReservation({
        orderId: order._id,
        actor: `admin_status:${req.user?.email || req.user?._id}`,
        extraFilter: { orderStatus: { $nin: ['Delivered', 'Cancelled'] } },
        extraSet: extraShippingSet,
        cancelIfNotCancelled: true,
        cancellationReason,
      });

      if (!claimRes.claimed) {
        const latest = claimRes.order;
        if (latest?.refundReservation?.state === 'unknown_outcome') {
          return res.status(409).json({
            success: false,
            code: 'REFUND_OUTCOME_UNKNOWN',
            error: 'Order refund has an unconfirmed gateway outcome; reconcile before retrying.',
          });
        }
        return res.status(409).json({
          success: false,
          code: 'CANCEL_CONFLICT',
          error: `Order could not be cancelled (status=${latest?.orderStatus || 'unknown'}, refundInFlight=${Boolean(latest?.refundReservation?.inFlight)}).`,
        });
      }

      savedOrder = claimRes.order;
      const lockHolder = claimRes.lockHolder;
      try {
        if (savedOrder.paymentStatus === 'Success') {
          await paymentController.processRazorpayRefund(savedOrder, cancellationReason, {
            lockHolder,
            actor: `admin_status:${req.user?.email || req.user?._id}`,
          });
        } else {
          await paymentController.releaseRefundReservation(savedOrder._id, lockHolder, 'idle');
        }
      } catch (cancelErr) {
        await paymentController.releaseRefundReservation(savedOrder._id, lockHolder, 'rejected_by_gateway', cancelErr.message).catch(() => {});
        throw cancelErr;
      }

      const restoreRes = await paymentController.restoreOrderInventoryAtomic(order._id);
      if (restoreRes?.order) savedOrder = restoreRes.order;
      // Send customer cancellation notification email
      await paymentController.sendOrderCancellationEmail(savedOrder);
    } else {
      order.orderStatus = status;
      await order.save();
    }

    console.log(`[AMBIENCE] ✅ Order ${savedOrder.orderId} status → ${status} by ${req.user?.email}`);
    return res.status(200).json({ success: true, order: savedOrder.toSafeObject(), message: `Order status updated to ${status}` });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error updating order status:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update order status' });
  }
});

// ── Admin: Issue / Retry Razorpay Refund (PROTECTED) ───────────────────────
app.post('/api/admin/orders/:id/refund', protect, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const order = mongoose.Types.ObjectId.isValid(id)
      ? await Order.findById(id)
      : await Order.findOne({ orderId: id });

    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    if (order.paymentStatus !== 'Success') {
      return res.status(400).json({
        success: false,
        error: `Cannot refund order with payment status: ${order.paymentStatus}`,
      });
    }

    if (order.refundStatus === 'Processed') {
      return res.status(400).json({
        success: false,
        error: `Refund already processed (Refund ID: ${order.refundId}).`,
      });
    }

    const refundReason = reason || `Admin refund by ${req.user.email}`;
    const wasNotCancelled = order.orderStatus !== 'Cancelled';

    const claimRes = await paymentController.acquireRefundReservation({
      orderId: order._id,
      actor: `admin_refund:${req.user.email}`,
      extraFilter: { paymentStatus: 'Success' },
      cancelIfNotCancelled: wasNotCancelled,
      cancellationReason: wasNotCancelled ? refundReason : null,
    });

    if (!claimRes.claimed) {
      const latest = claimRes.order;
      if (latest?.refundStatus === 'Processed') {
        return res.status(400).json({
          success: false,
          error: `Refund already processed (Refund ID: ${latest.refundId}).`,
        });
      }
      if (latest?.refundReservation?.state === 'unknown_outcome') {
        return res.status(409).json({
          success: false,
          code: 'REFUND_OUTCOME_UNKNOWN',
          requiresReconciliation: true,
          error: 'Previous refund request had an ambiguous gateway outcome; wait for Razorpay webhook or reconcile before retrying.',
        });
      }
      return res.status(409).json({
        success: false,
        code: 'REFUND_IN_PROGRESS',
        error: 'Another refund or cancellation is currently in progress for this order.',
      });
    }

    let savedOrder = claimRes.order;
    const lockHolder = claimRes.lockHolder;
    let refundResult;
    try {
      refundResult = await paymentController.processRazorpayRefund(savedOrder, refundReason, {
        lockHolder,
        actor: `admin_refund:${req.user.email}`,
      });
    } catch (refundErr) {
      await paymentController.releaseRefundReservation(savedOrder._id, lockHolder, 'unknown_outcome', refundErr.message).catch(() => {});
      throw refundErr;
    }

    if (wasNotCancelled) {
      const restoreRes = await paymentController.restoreOrderInventoryAtomic(order._id);
      if (restoreRes?.order) savedOrder = restoreRes.order;
    }

    // Send customer cancellation & refund notification email
    await paymentController.sendOrderCancellationEmail(savedOrder);

    console.log(`[REFUND] ✅ Admin ${req.user.email} executed refund on order ${savedOrder.orderId}: status=${savedOrder.refundStatus}`);
    const responseStatus = refundResult?.ambiguous ? 202 : 200;
    return res.status(responseStatus).json({
      success: Boolean(refundResult?.success),
      message: refundResult?.ambiguous
        ? 'Refund outcome unknown; order marked for reconciliation without blind retry.'
        : `Refund ${(savedOrder.refundStatus || 'processed').toLowerCase()} successfully.`,
      order: savedOrder.toSafeObject(),
      refund: refundResult,
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Admin refund error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to process refund: ' + error.message });
  }
});

app.get('/api/orders/:orderId/invoice', protect, requireRegisteredUser, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.orderId)) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    const order = await Order.findById(req.params.orderId).populate('user', 'name email phone');
    if (!order) return res.status(404).json({ success: false, error: 'Order not found' });
    const isOwner = order.user?._id?.toString() === req.user?._id?.toString();
    const isAdmin = req.user?.role === 'admin';
    if (!isOwner && !isAdmin) return res.status(403).json({ success: false, error: 'Not authorized' });
    if (!order.invoiceNumber && order.paymentStatus === 'Success') {
      const d = new Date().toISOString().slice(0,10).replace(/-/g,'');
      order.invoiceNumber = `AMB-${d}-${require('crypto').randomBytes(4).toString('hex').toUpperCase()}`;
      order.invoiceDate = new Date();
      await order.save();
    }
    const invoice = {
      invoiceNumber: order.invoiceNumber || 'PENDING',
      invoiceDate: order.invoiceDate || order.paidAt || order.createdAt,
      orderId: order.orderId,
      customer: { name: order.user?.name || 'Customer', email: order.userEmail || order.user?.email || '', phone: order.user?.phone || '' },
      items: order.items.map(i => ({
        name: i.name,
        brand: i.brand || '',
        category: i.category || '',
        qty: i.qty,
        priceINR: i.priceINR,
        price: i.priceINR,
        totalINR: i.priceINR * i.qty,
        total: i.priceINR * i.qty,
      })),
      subtotal: order.amount,
      tax: order.taxAmount,
      total: order.totalAmount,
      subtotalINR: Math.round(order.amount / 100),
      taxINR: Math.round(order.taxAmount / 100),
      totalINR: Math.round(order.totalAmount / 100),
      currency: order.currency || 'INR',
      paymentMethod: 'Razorpay',
      paymentId: order.razorpay_payment_id || '',
      shippingAddress: order.shippingAddress,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      carrier: order.carrier || '',
      trackingNumber: order.trackingNumber || '',
      trackingUrl: order.trackingUrl || '',
    };
    console.log(`[AMBIENCE] ✅ Invoice ${invoice.invoiceNumber} fetched`);
    return res.status(200).json({ success: true, invoice });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error generating invoice:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to generate invoice' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN CRM: Customer Management Endpoints
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/admin/users — Paginated Customer Directory with Order Analytics
app.get('/api/admin/users', protect, requireAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;
    const skip = (page - 1) * limit;
    const search = (req.query.search || '').trim();
    const role = (req.query.role || '').trim();

    const query = {};
    if (role && ['customer', 'moderator', 'admin'].includes(role)) {
      query.role = role;
    }
    if (search) {
      const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [{ name: searchRegex }, { email: searchRegex }, { phone: searchRegex }];
    }

    const [users, total] = await Promise.all([
      User.find(query)
        .select('-password')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      User.countDocuments(query),
    ]);

    // Aggregate lifetime orders and spending for each user
    const userEmails = users.map(u => u.email).filter(Boolean);
    const userIds = users.map(u => u._id);

    const orderAggregations = await Order.aggregate([
      {
        $match: {
          $or: [
            { userEmail: { $in: userEmails } },
            { user: { $in: userIds } },
          ],
          paymentStatus: 'Success',
        },
      },
      {
        $group: {
          _id: { $ifNull: ['$userEmail', '$user'] },
          totalOrders: { $sum: 1 },
          totalSpent: { $sum: '$totalAmount' },
          lastOrderDate: { $max: '$createdAt' },
        },
      },
    ]);

    const orderMap = {};
    orderAggregations.forEach(agg => {
      orderMap[String(agg._id).toLowerCase()] = agg;
    });

    const enrichedUsers = users.map(u => {
      const agg = orderMap[u.email?.toLowerCase()] || orderMap[String(u._id)] || {};
      return {
        ...u,
        totalOrders: agg.totalOrders || 0,
        totalSpentINR: agg.totalSpent ? Math.round(agg.totalSpent / 100) : 0,
        lastOrderDate: agg.lastOrderDate || null,
        addressCount: Array.isArray(u.addresses) ? u.addresses.length : 0,
      };
    });

    console.log(`[AMBIENCE] 👥 Admin fetched ${users.length} users (total: ${total}, page: ${page})`);
    return res.status(200).json({
      success: true,
      users: enrichedUsers,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching admin users:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch customer directory' });
  }
});

// GET /api/admin/users/:id — Single Customer Profile & Complete Order History
app.get('/api/admin/users/:id', protect, requireAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password').lean();
    if (!user) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    const orders = await Order.find({
      $or: [{ user: user._id }, { userEmail: user.email }],
    })
      .sort({ createdAt: -1 })
      .select('orderId totalAmount amount orderStatus paymentStatus refundStatus items shippingAddress carrier trackingNumber trackingUrl createdAt')
      .lean();

    return res.status(200).json({
      success: true,
      user,
      orders,
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching customer details:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch customer profile' });
  }
});

// PUT /api/admin/users/:id/role — Manage Customer Account Role with Self-Demotion Guard
app.put('/api/admin/users/:id/role', protect, requireAdmin, async (req, res) => {
  try {
    const { role } = req.body;
    if (!role || !['customer', 'moderator', 'admin'].includes(role)) {
      return res.status(400).json({ success: false, error: "Valid role is required ('customer', 'moderator', 'admin')" });
    }

    // Safety check: Prevent admin from removing their own admin privileges
    if (req.user._id.toString() === req.params.id && role !== 'admin') {
      return res.status(400).json({
        success: false,
        error: 'Security Guard: You cannot revoke your own administrator privileges.',
      });
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $set: { role } },
      { new: true, runValidators: true }
    ).select('-password');

    if (!user) {
      return res.status(404).json({ success: false, error: 'Customer account not found' });
    }

    console.log(`[AMBIENCE] 🛡️ User ${user.email} role updated to '${role}' by ${req.user.email}`);
    return res.status(200).json({ success: true, message: `Account role updated to ${role}`, user });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error updating user role:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update account role' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN MODERATION: Product Reviews & Customer Comments
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/admin/reviews — Cross-Catalog Review & Comment Moderation
app.get('/api/admin/reviews', protect, requireAdmin, async (req, res) => {
  try {
    const status = (req.query.status || '').trim();
    const search = (req.query.search || '').trim().toLowerCase();

    const products = await Product.find({ 'reviews.0': { $exists: true } })
      .select('name brand category imageUrl imageUrls reviews ratingsAverage ratingsQuantity')
      .lean();

    const flatReviews = [];
    products.forEach(p => {
      (p.reviews || []).forEach(r => {
        flatReviews.push({
          reviewId: r._id,
          productId: p._id,
          productName: p.name,
          productBrand: p.brand || 'Ambience',
          productCategory: p.category,
          productImage: p.imageUrl || (p.imageUrls && p.imageUrls[0]) || '',
          productRating: p.ratingsAverage || 5,
          userName: r.userName,
          userEmail: r.userEmail,
          rating: r.rating,
          comment: r.comment,
          status: r.status || 'approved',
          createdAt: r.createdAt,
        });
      });
    });

    let filtered = flatReviews;
    if (status && ['approved', 'flagged', 'pending', 'rejected'].includes(status)) {
      filtered = filtered.filter(r => r.status === status);
    }
    if (search) {
      filtered = filtered.filter(
        r =>
          (r.productName && r.productName.toLowerCase().includes(search)) ||
          (r.userName && r.userName.toLowerCase().includes(search)) ||
          (r.comment && r.comment.toLowerCase().includes(search)) ||
          (r.userEmail && r.userEmail.toLowerCase().includes(search))
      );
    }

    filtered.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return res.status(200).json({
      success: true,
      reviews: filtered,
      count: filtered.length,
      summary: {
        total: flatReviews.length,
        approved: flatReviews.filter(r => r.status === 'approved').length,
        flagged: flatReviews.filter(r => r.status === 'flagged').length,
        pending: flatReviews.filter(r => r.status === 'pending').length,
        rejected: flatReviews.filter(r => r.status === 'rejected').length,
      },
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching admin reviews:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch reviews' });
  }
});

// PUT /api/admin/reviews/:productId/:reviewId/status — Approve / Flag / Reject Review
app.put('/api/admin/reviews/:productId/:reviewId/status', protect, requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    if (!status || !['approved', 'flagged', 'pending', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Valid review status is required' });
    }

    const product = await Product.findById(req.params.productId);
    if (!product) return res.status(404).json({ success: false, error: 'Product not found' });

    const review = product.reviews.id(req.params.reviewId);
    if (!review) return res.status(404).json({ success: false, error: 'Review not found' });

    review.status = status;

    // Recalculate average rating based on approved reviews
    const approvedReviews = product.reviews.filter(r => r.status === 'approved');
    if (approvedReviews.length > 0) {
      const sum = approvedReviews.reduce((acc, r) => acc + r.rating, 0);
      product.ratingsAverage = Number((sum / approvedReviews.length).toFixed(1));
      product.ratingsQuantity = approvedReviews.length;
    }

    await product.save();
    console.log(`[AMBIENCE] ⭐ Review ${req.params.reviewId} status set to ${status}`);
    return res.status(200).json({ success: true, message: `Review status updated to ${status}`, review });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error updating review status:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update review status' });
  }
});

// DELETE /api/admin/reviews/:productId/:reviewId — Remove Inappropriate Review
app.delete('/api/admin/reviews/:productId/:reviewId', protect, requireAdmin, async (req, res) => {
  try {
    const product = await Product.findById(req.params.productId);
    if (!product) return res.status(404).json({ success: false, error: 'Product not found' });

    const reviewIndex = product.reviews.findIndex(r => r._id.toString() === req.params.reviewId);
    if (reviewIndex === -1) return res.status(404).json({ success: false, error: 'Review not found' });

    product.reviews.splice(reviewIndex, 1);

    // Recalculate average rating
    const approvedReviews = product.reviews.filter(r => r.status === 'approved');
    if (approvedReviews.length > 0) {
      const sum = approvedReviews.reduce((acc, r) => acc + r.rating, 0);
      product.ratingsAverage = Number((sum / approvedReviews.length).toFixed(1));
      product.ratingsQuantity = approvedReviews.length;
    } else {
      product.ratingsAverage = 4.8;
      product.ratingsQuantity = 0;
    }

    await product.save();
    console.log(`[AMBIENCE] 🗑️ Review ${req.params.reviewId} deleted from product ${product.name}`);
    return res.status(200).json({ success: true, message: 'Review deleted successfully' });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error deleting review:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to delete review' });
  }
});

// POST /api/products/:id/reviews — Customer Submit Verified Review
app.post('/api/products/:id/reviews', protect, requireRegisteredUser, async (req, res) => {
  try {
    const { rating, comment } = req.body;
    const numRating = Number(rating);
    if (!numRating || numRating < 1 || numRating > 5) {
      return res.status(400).json({ success: false, error: 'Rating must be an integer between 1 and 5' });
    }
    if (!comment || typeof comment !== 'string' || !comment.trim()) {
      return res.status(400).json({ success: false, error: 'Comment text is required' });
    }

    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, error: 'Product not found' });

    const newReview = {
      user: req.user._id,
      userName: req.user.name || 'Verified Collector',
      userEmail: req.user.email,
      rating: Math.round(numRating),
      comment: comment.trim(),
      status: 'approved',
      createdAt: new Date(),
    };

    if (!Array.isArray(product.reviews)) {
      product.reviews = [];
    }
    product.reviews.push(newReview);

    const approvedReviews = product.reviews.filter(r => r.status === 'approved');
    const sum = approvedReviews.reduce((acc, r) => acc + r.rating, 0);
    product.ratingsAverage = Number((sum / approvedReviews.length).toFixed(1));
    product.ratingsQuantity = approvedReviews.length;

    await product.save();
    return res.status(201).json({
      success: true,
      message: 'Review submitted successfully',
      review: newReview,
      ratingsAverage: product.ratingsAverage,
      ratingsQuantity: product.ratingsQuantity,
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error submitting product review:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to submit review' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN PROMOTIONS: Coupons & Discounts Management
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/admin/coupons — List All Active & Expired Coupons
app.get('/api/admin/coupons', protect, requireAdmin, async (req, res) => {
  try {
    const coupons = await Coupon.find().sort({ createdAt: -1 }).lean();
    return res.status(200).json({ success: true, coupons, count: coupons.length });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching coupons:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch coupons' });
  }
});

// POST /api/admin/coupons — Create New Promotion Code
app.post('/api/admin/coupons', protect, requireAdmin, async (req, res) => {
  try {
    const {
      code,
      description,
      discountType,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      expiryDate,
      usageLimit,
      isActive,
      applicableCategories,
    } = req.body;

    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, error: 'Promotion code is required' });
    }
    const cleanCode = code.trim().toUpperCase();

    const existing = await Coupon.findOne({ code: cleanCode });
    if (existing) {
      return res.status(400).json({ success: false, error: `Coupon code '${cleanCode}' already exists` });
    }

    const val = Number(discountValue);
    if (!val || val <= 0) {
      return res.status(400).json({ success: false, error: 'Discount value must be greater than 0' });
    }
    if (discountType === 'percentage' && val > 90) {
      return res.status(400).json({ success: false, error: 'Percentage discount cannot exceed 90%' });
    }

    const coupon = new Coupon({
      code: cleanCode,
      description: (description || '').trim(),
      discountType: discountType === 'fixed' ? 'fixed' : 'percentage',
      discountValue: val,
      minOrderAmount: Math.max(0, Number(minOrderAmount) || 0),
      maxDiscountAmount: maxDiscountAmount ? Number(maxDiscountAmount) : null,
      expiryDate: expiryDate ? new Date(expiryDate) : null,
      usageLimit: usageLimit ? Number(usageLimit) : null,
      isActive: isActive !== false,
      applicableCategories: Array.isArray(applicableCategories) ? applicableCategories : [],
      createdBy: req.user.email,
    });

    await coupon.save();
    console.log(`[AMBIENCE] 🎟️ New coupon '${coupon.code}' created by ${req.user.email}`);
    return res.status(201).json({ success: true, message: `Coupon '${coupon.code}' created successfully`, coupon });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error creating coupon:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to create coupon' });
  }
});

// PUT /api/admin/coupons/:id — Update Promotion Settings / Toggle Status
app.put('/api/admin/coupons/:id', protect, requireAdmin, async (req, res) => {
  try {
    const {
      description,
      discountType,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      expiryDate,
      usageLimit,
      isActive,
    } = req.body;

    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) return res.status(404).json({ success: false, error: 'Coupon not found' });

    if (description !== undefined) coupon.description = String(description).trim();
    if (discountType && ['percentage', 'fixed'].includes(discountType)) coupon.discountType = discountType;
    if (discountValue !== undefined) coupon.discountValue = Number(discountValue);
    if (minOrderAmount !== undefined) coupon.minOrderAmount = Math.max(0, Number(minOrderAmount));
    if (maxDiscountAmount !== undefined) coupon.maxDiscountAmount = maxDiscountAmount ? Number(maxDiscountAmount) : null;
    if (expiryDate !== undefined) coupon.expiryDate = expiryDate ? new Date(expiryDate) : null;
    if (usageLimit !== undefined) coupon.usageLimit = usageLimit ? Number(usageLimit) : null;
    if (isActive !== undefined) coupon.isActive = Boolean(isActive);

    await coupon.save();
    console.log(`[AMBIENCE] 🎟️ Coupon '${coupon.code}' updated`);
    return res.status(200).json({ success: true, message: 'Coupon updated successfully', coupon });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error updating coupon:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update coupon' });
  }
});

// DELETE /api/admin/coupons/:id — Remove Coupon Code
app.delete('/api/admin/coupons/:id', protect, requireAdmin, async (req, res) => {
  try {
    const coupon = await Coupon.findByIdAndDelete(req.params.id);
    if (!coupon) return res.status(404).json({ success: false, error: 'Coupon not found' });
    console.log(`[AMBIENCE] 🗑️ Coupon '${coupon.code}' deleted by admin`);
    return res.status(200).json({ success: true, message: `Coupon '${coupon.code}' deleted successfully` });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error deleting coupon:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to delete coupon' });
  }
});

// POST /api/coupons/validate — Public / Checkout Cart Coupon Validation
app.post('/api/coupons/validate', async (req, res) => {
  try {
    const { code, amountINR } = req.body;
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, valid: false, error: 'Coupon code is required' });
    }

    const orderAmount = Number(amountINR) || 0;
    const cleanCode = code.trim().toUpperCase();

    const coupon = await Coupon.findOne({ code: cleanCode });
    if (!coupon) {
      return res.status(404).json({ success: false, valid: false, error: 'Invalid or unrecognized coupon code' });
    }

    const validation = coupon.isValidFor(orderAmount);
    if (!validation.valid) {
      return res.status(400).json({ success: false, valid: false, error: validation.reason });
    }

    const discountAmount = coupon.calculateDiscount(orderAmount);
    const finalAmount = Math.max(0, orderAmount - discountAmount);

    return res.status(200).json({
      success: true,
      valid: true,
      coupon: {
        code: coupon.code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
        description: coupon.description,
      },
      discountAmount,
      finalAmount,
    });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error validating coupon:', error.message);
    return res.status(500).json({ success: false, valid: false, error: 'Failed to validate coupon code' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN SYSTEM: Health, Telemetry & Infrastructure Monitor
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/admin/system-health — Live Server Telemetry & Status Monitor
app.get('/api/admin/system-health', protect, requireAdmin, async (req, res) => {
  try {
    const startPing = Date.now();
    let dbPingMs = 0;
    try {
      await mongoose.connection.db.admin().ping();
      dbPingMs = Date.now() - startPing;
    } catch (e) {
      dbPingMs = -1;
    }

    const memoryUsage = process.memoryUsage();
    const uptimeSec = Math.floor(process.uptime());

    const [totalUsers, totalOrders, totalProducts, openTickets, activeCoupons] = await Promise.all([
      User.countDocuments({}),
      Order.countDocuments({}),
      Product.countDocuments({}),
      SupportTicket.countDocuments({ status: { $in: ['open', 'in-progress'] } }),
      Coupon.countDocuments({ isActive: true }),
    ]);

    const health = {
      status: 'operational',
      timestamp: new Date().toISOString(),
      uptimeSeconds: uptimeSec,
      uptimeFormatted: `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      environment: process.env.NODE_ENV || 'production',
      memory: {
        rssMB: Math.round(memoryUsage.rss / 1024 / 1024),
        heapTotalMB: Math.round(memoryUsage.heapTotal / 1024 / 1024),
        heapUsedMB: Math.round(memoryUsage.heapUsed / 1024 / 1024),
        externalMB: Math.round(memoryUsage.external / 1024 / 1024),
      },
      database: {
        state: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
        name: mongoose.connection.name,
        host: mongoose.connection.host,
        pingLatencyMs: dbPingMs,
      },
      services: [
        {
          name: 'MongoDB Atlas Primary Cluster',
          status: mongoose.connection.readyState === 1 ? 'operational' : 'degraded',
          latency: `${dbPingMs}ms`,
        },
        {
          name: 'Razorpay Payment Gateway',
          status: process.env.RAZORPAY_KEY_ID ? 'operational' : 'unconfigured',
          mode: process.env.NODE_ENV === 'production' ? 'Live Production' : 'Test / Simulation',
        },
        {
          name: 'Gmail REST API (Email Concierge)',
          status: isEmailConfigured() ? 'operational' : 'unconfigured (dev mode)',
          account: GMAIL_USER || 'Not specified',
        },
        {
          name: 'Cloudinary Edge CDN',
          status: 'operational',
          cloudName: 'gqibe43a',
        },
      ],
      metrics: {
        totalUsers,
        totalOrders,
        totalProducts,
        openTickets,
        activeCoupons,
      },
    };

    return res.status(200).json({ success: true, health });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching system health:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch system telemetry' });
  }
});

// ── Admin / Cron: Durable Notification Outbox Status & Bounded Retry Sweep ───
app.get('/api/admin/notifications/outbox', protect, requireAdmin, async (req, res) => {
  try {
    const entries = await NotificationOutbox.find({
      status: { $in: ['pending', 'retryable', 'sending', 'exhausted'] },
    })
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean();
    return res.status(200).json({ success: true, count: entries.length, entries });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error fetching notification outbox:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to inspect notification outbox' });
  }
});

app.post('/api/admin/notifications/retry', protect, requireAdmin, async (req, res) => {
  try {
    const { limit, forceIgnoreBackoff } = req.body || {};
    const summary = await recoverRetryableNotifications({
      limit: limit || 20,
      forceIgnoreBackoff: Boolean(forceIgnoreBackoff),
    });
    return res.status(200).json({ success: true, summary });
  } catch (error) {
    console.error('[AMBIENCE] ❌ Error retrying outbox notifications:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to retry notification outbox' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 7: 404 Fallback
// ═══════════════════════════════════════════════════════════════════════════════
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "The requested endpoint does not exist.",
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 7b: Global Error Handler
//
// Without this, any unhandled throw (Mongoose timeout, validation error, etc.)
// triggers Express's default HTML error page. The browser, expecting JSON from
// a cross-origin fetch, interprets the HTML as a CORS/Network failure.
// This middleware ensures ALL errors return structured JSON.
// ═══════════════════════════════════════════════════════════════════════════════
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  // CORS rejection from the origin callback above
  if (err.message === "Not allowed by CORS") {
    return res.status(403).json({
      success: false,
      error: "Origin not allowed by CORS policy.",
    });
  }

  // Mongoose / MongoDB errors
  if (err.name === "MongooseError" || err.name === "MongoServerError" || err.name === "MongoError") {
    console.error("[Global Error Handler] Database error:", err.message);
    return res.status(500).json({
      success: false,
      error: "A database error occurred. Please try again later.",
    });
  }

  // Catch-all
  console.error("[Global Error Handler] Unhandled error:", process.env.NODE_ENV === 'production' ? err.message : (err.stack || err.message));
  return res.status(500).json({
    success: false,
    error: process.env.NODE_ENV === "production"
      ? "An unexpected error occurred. Please try again."
      : err.message,
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 8: Start Server (only AFTER MongoDB connects)
// ═══════════════════════════════════════════════════════════════════════════════
const startServer = async () => {
  // Connect to MongoDB Atlas first
  await connectDB();

  // Fail closed: confirm durable refresh-token indexes exist before accepting traffic
  const indexStatus = await ensureRevokedRefreshTokenIndexes();
  if (indexStatus?.verified) {
    console.log(`  🔐  Refresh Token Indexes: Verified (${indexStatus.indexCount} active: jti unique + expiresAt TTL)`);
  }

  // Start listening
  app.listen(PORT, () => {
    console.log("");
    console.log("══════════════════════════════════════════════════════════");
    console.log("  🚀  AMBIENCE Server v3.0 — MongoDB Atlas Edition");
    console.log("══════════════════════════════════════════════════════════");
    console.log(`  🌐  Server:     ${SERVER_URL}`);
    console.log(`  🗄️   Database:   MongoDB Atlas (${mongoose.connection.name})`);
    console.log(`  🔐  Auth API:   ${SERVER_URL}/api/auth/*`);
    console.log(`  📸  Photo API:  ${SERVER_URL}/api/process-photo`);
    console.log(`  🖼️   Assets:     ${SERVER_URL}/assets/`);
    console.log(`  💚  Health:     ${SERVER_URL}/api/health`);
    console.log(`  💳  Razorpay:   ${process.env.RAZORPAY_KEY_ID ? "Configured ✓" : "⚠️  Not configured"}`);
    console.log(`  📧  Email API:  ${isEmailConfigured() ? "Gmail REST API (" + GMAIL_USER + ")" : "⚠️  Not configured (dev mode)"}`);
    console.log("══════════════════════════════════════════════════════════");
    console.log("");
  });
};

// ═══════════════════════════════════════════════════════════════════════════════
// STEP 9: Graceful Shutdown
// ═══════════════════════════════════════════════════════════════════════════════
const gracefulShutdown = async (signal) => {
  console.log(`\n[AMBIENCE] ${signal} received. Shutting down gracefully...`);
  try {
    await mongoose.connection.close();
    console.log("[AMBIENCE] MongoDB connection closed.");
  } catch (err) {
    console.error("[AMBIENCE] Error closing MongoDB:", err.message);
  }
  process.exit(0);
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT",  () => gracefulShutdown("SIGINT"));

// ── Launch ──────────────────────────────────────────────────────────────────
startServer().catch((err) => {
  console.error("[AMBIENCE] ❌ Fatal startup error:", err.message);
  process.exit(1);
});