// ─────────────────────────────────────────────────────────────────────────────
// controllers/paymentController.js
//
// AMBIENCE — Razorpay Payment Gateway Controller (Production-Hardened)
//
// Three endpoints:
//   1. createOrder    — Creates a Razorpay order + saves a pending Order in MongoDB
//   2. verifyPayment  — Server-side HMAC-SHA256 signature verification
//   3. getMyOrders    — Returns authenticated user's order history
//
// SECURITY PRINCIPLES:
//   • No raw financial data (card numbers, CVVs) ever touches this server
//   • Signature verification is ALWAYS server-side (crypto.createHmac)
//   • The frontend NEVER computes hashes — it only forwards Razorpay tokens
//   • All routes are JWT-protected via the `protect` middleware
//   • The paymentGuard middleware blocks any raw card data in requests
//   • Idempotent verification — duplicate calls return existing result
//   • Demo mode locked behind NODE_ENV !== 'production'
//   • Server-side price validation against Product collection
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require("crypto");
const mongoose = require("mongoose");
const Razorpay = require("razorpay");
const Order = require("../models/Order");
const Product = require("../models/Product");
const InventoryOperation = require("../models/InventoryOperation");
const { enqueueAndDispatchOrderNotification } = require("../utils/notificationOutbox");

const buildInvoiceFields = () => {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const rand = crypto.randomBytes(4).toString("hex").toUpperCase();
  return {
    invoiceNumber: `AMB-${d}-${rand}`,
    invoiceDate: new Date(),
  };
};

/**
 * Execute work inside a strict MongoDB ACID transaction.
 * Never silently falls back to non-transactional mutations if transactions are unavailable.
 */
const runWithMongoTransaction = async (workFn) => {
  if (typeof mongoose.startSession !== "function") {
    throw new Error("MongoDB transactions are required (mongoose.startSession unavailable).");
  }
  const session = await mongoose.startSession();
  try {
    if (typeof session.withTransaction === "function") {
      let result;
      await session.withTransaction(async () => {
        result = await workFn(session);
      });
      return result;
    }
    session.startTransaction();
    try {
      const result = await workFn(session);
      await session.commitTransaction();
      return result;
    } catch (txErr) {
      try {
        await session.abortTransaction();
      } catch (_abortErr) {}
      throw txErr;
    }
  } finally {
    if (typeof session.endSession === "function") {
      await session.endSession();
    }
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// Razorpay Instance
//
// Reads credentials from environment variables.
// NEVER hardcode keys — they live in .env only.
// ═══════════════════════════════════════════════════════════════════════════════
const sanitizeEnv = (val) => {
  if (!val || typeof val !== "string") return "";
  let clean = val.trim();
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  return clean;
};

const isPlaceholder = (val) => {
  if (!val || typeof val !== "string") return true;
  const lower = val.toLowerCase().trim();
  return (
    lower === "" ||
    lower.includes("your_") ||
    lower.includes("placeholder") ||
    lower.includes("xxxx") ||
    lower === "rzp_test_your_key_id" ||
    lower === "your_key_secret"
  );
};

const sanitizedKeyId = sanitizeEnv(process.env.RAZORPAY_KEY_ID);
const sanitizedKeySecret = sanitizeEnv(process.env.RAZORPAY_KEY_SECRET);

const RAZORPAY_KEY_ID = isPlaceholder(sanitizedKeyId) ? "" : sanitizedKeyId;
const RAZORPAY_KEY_SECRET = isPlaceholder(sanitizedKeySecret) ? "" : sanitizedKeySecret;
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const ALLOW_DEMO_PAYMENTS = process.env.ALLOW_DEMO_PAYMENTS === "true";

let razorpayInstance = null;

if (RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET) {
  razorpayInstance = new Razorpay({
    key_id: RAZORPAY_KEY_ID,
    key_secret: RAZORPAY_KEY_SECRET,
  });
  console.log(`  ✅  Razorpay initialized (${IS_PRODUCTION ? "LIVE Mode" : "Test Mode"})`);
} else {
  console.warn(
    "  ⚠️   Razorpay credentials missing in .env — payment routes will be disabled."
  );
}

const OBJECT_ID_HEX_REGEX = /^[0-9a-fA-F]{24}$/;

const FORBIDDEN_TOP_PRICE_FIELDS = [
  "subtotal",
  "subtotalINR",
  "tax",
  "taxINR",
  "taxAmount",
  "total",
  "totalINR",
  "totalAmount",
  "amount",
  "discount",
  "discountAmount",
  "finalAmount",
];

const FORBIDDEN_ITEM_OVERRIDE_FIELDS = [
  "priceDelta",
  "variantPrice",
  "unitPrice",
  "discount",
  "discountAmount",
  "coupon",
  "couponCode",
  "subtotal",
  "total",
  "totalAmount",
];

const isRegisteredActor = (req) =>
  Boolean(
    req?.user &&
      !req.isGuest &&
      req.user.isGuest !== true &&
      req.user.role !== "guest" &&
      req.user._id &&
      mongoose.Types.ObjectId.isValid(req.user._id)
  );

const trimOrNull = (val) => {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const validateNoClientPriceOverrides = (body = {}) => {
  if (
    (body.coupon !== undefined && body.coupon !== null) ||
    (body.couponCode !== undefined &&
      body.couponCode !== null &&
      String(body.couponCode).trim() !== "")
  ) {
    return {
      ok: false,
      code: "COUPON_CHECKOUT_NOT_SUPPORTED",
      error:
        "Checkout coupon redemption is not supported during order creation; order totals are calculated strictly from verified catalog prices.",
    };
  }

  for (const field of FORBIDDEN_TOP_PRICE_FIELDS) {
    if (body[field] !== undefined && body[field] !== null) {
      return {
        ok: false,
        code: "CLIENT_PRICE_OVERRIDE_FORBIDDEN",
        error: `Client-supplied financial field "${field}" is not permitted.`,
      };
    }
  }

  return { ok: true };
};

const computeVariantAddOnDeltas = (dbProduct, selectedColor, selectedSize) => {
  const hasColorVariants = Array.isArray(dbProduct.colorVariants) && dbProduct.colorVariants.length > 0;
  const hasSizeVariants = Array.isArray(dbProduct.sizeVariants) && dbProduct.sizeVariants.length > 0;
  let colorDelta = 0;
  let sizeDelta = 0;
  const labels = [];

  if (selectedColor) {
    const matchedColor = hasColorVariants
      ? dbProduct.colorVariants.find((c) => String(c.name || "").trim() === selectedColor)
      : null;
    if (!matchedColor) {
      return {
        ok: false,
        code: "INVALID_VARIANT_SELECTION",
        error: `Selected colour "${selectedColor}" for "${dbProduct.name}" is invalid or unavailable.`,
      };
    }
    colorDelta = Number(matchedColor.priceDelta) || 0;
    if (!Number.isFinite(colorDelta)) {
      return {
        ok: false,
        code: "INVALID_PRODUCT_PRICE",
        error: `Invalid color variant pricing for "${dbProduct.name}".`,
      };
    }
    labels.push(matchedColor.name.trim());
  }

  if (selectedSize) {
    const matchedSize = hasSizeVariants
      ? dbProduct.sizeVariants.find((s) => String(s.label || "").trim() === selectedSize)
      : null;
    if (!matchedSize) {
      return {
        ok: false,
        code: "INVALID_VARIANT_SELECTION",
        error: `Selected option "${selectedSize}" for "${dbProduct.name}" is invalid or unavailable.`,
      };
    }
    sizeDelta = Number(matchedSize.priceDelta) || 0;
    if (!Number.isFinite(sizeDelta)) {
      return {
        ok: false,
        code: "INVALID_PRODUCT_PRICE",
        error: `Invalid size variant pricing for "${dbProduct.name}".`,
      };
    }
    labels.push(matchedSize.label.trim());
  }

  return { ok: true, colorDelta, sizeDelta, labels };
};

const isOrderOwnedByCaller = (candidate, caller) => {
  if (!candidate || !caller) return false;
  const callerId = caller._id ? String(caller._id) : "";
  if (candidate.user && mongoose.Types.ObjectId.isValid(candidate.user)) {
    return Boolean(callerId) && candidate.user.toString() === callerId;
  }
  // Narrow legacy fallback ONLY for historical orders lacking a valid user ObjectId
  const callerEmail = typeof caller.email === "string" ? caller.email.trim().toLowerCase() : "";
  const orderEmail = typeof candidate.userEmail === "string" ? candidate.userEmail.trim().toLowerCase() : "";
  return Boolean(callerEmail && orderEmail && callerEmail === orderEmail);
};

const buildVariantElemMatch = (item) => {
  if (item?.variantId && mongoose.Types.ObjectId.isValid(item.variantId)) {
    return { _id: new mongoose.Types.ObjectId(item.variantId) };
  }
  const vs = item?.variantSelection;
  if (!vs || typeof vs !== "object") return null;

  const hasMatrixFields = Boolean(
    trimOrNull(vs.styleName) ||
      trimOrNull(vs.size) ||
      trimOrNull(vs.color) ||
      trimOrNull(vs.configuration)
  );
  if (!hasMatrixFields) return null;

  const elemMatch = {};
  for (const field of ["styleName", "size", "color", "configuration"]) {
    const val = trimOrNull(vs[field]);
    elemMatch[field] = val ? val : { $in: [null, ""] };
  }
  return elemMatch;
};

const isVariantDocMatch = (variantDoc, item) => {
  if (!variantDoc) return false;
  if (item?.variantId && variantDoc._id && String(variantDoc._id) === String(item.variantId)) {
    return true;
  }
  const vs = item?.variantSelection;
  if (!vs) return false;
  return ["styleName", "size", "color", "configuration"].every(
    (field) => (trimOrNull(variantDoc[field]) || null) === (trimOrNull(vs[field]) || null)
  );
};

const resolveAuthoritativeItem = (dbProduct, item) => {
  if (dbProduct.status !== "live" || dbProduct.isApproved === false) {
    return {
      ok: false,
      code: "PRODUCT_UNAVAILABLE",
      error: `Product "${dbProduct.name || "Requested item"}" is not currently available for purchase.`,
    };
  }

  const dealPrice =
    typeof dbProduct.dealPrice === "number" &&
    Number.isFinite(dbProduct.dealPrice) &&
    dbProduct.dealPrice > 0
      ? dbProduct.dealPrice
      : null;
  const retailPrice =
    typeof dbProduct.retailPrice === "number" &&
    Number.isFinite(dbProduct.retailPrice) &&
    dbProduct.retailPrice > 0
      ? dbProduct.retailPrice
      : null;
  const basePrice = dealPrice ?? retailPrice;

  if (!basePrice || !Number.isFinite(basePrice) || basePrice <= 0) {
    return {
      ok: false,
      code: "INVALID_PRODUCT_PRICE",
      error: `Product "${dbProduct.name}" does not have a valid catalog price.`,
    };
  }

  const selectedColor = trimOrNull(item.selectedColor);
  const selectedSize = trimOrNull(item.selectedStorage || item.selectedSize);
  const selectedStyle = trimOrNull(item.selectedStyle || item.styleName);
  const selectedVariantSize = trimOrNull(item.selectedVariantSize);
  const selectedVariantColor = trimOrNull(item.selectedVariantColor);
  const selectedConfig = trimOrNull(item.selectedConfiguration || item.configuration);

  const hasMatrix = Array.isArray(dbProduct.variants) && dbProduct.variants.length > 0;
  const hasConfiguredMatrixVariants =
    hasMatrix &&
    dbProduct.variants.some(
      (v) =>
        trimOrNull(v.styleName) ||
        trimOrNull(v.size) ||
        trimOrNull(v.color) ||
        trimOrNull(v.configuration)
    );

  let unitPrice = basePrice;
  let matchedVariantKey = null;
  let matchedVariantStock = null;
  let matchedVariantIsTracked = false;
  let isMatrixVariant = false;
  let variantId = null;
  let variantSelection = null;
  const selectedLabels = [];

  const explicitMatrixSelection = Boolean(
    selectedStyle || selectedVariantSize || selectedVariantColor || selectedConfig
  );

  if (hasConfiguredMatrixVariants && !explicitMatrixSelection) {
    return {
      ok: false,
      code: "INVALID_VARIANT_SELECTION",
      error: `Please select a valid variant for "${dbProduct.name}".`,
    };
  }

  if (hasMatrix && explicitMatrixSelection) {
    const matchIndex = dbProduct.variants.findIndex(
      (v) =>
        (!selectedStyle || String(v.styleName || "").trim() === selectedStyle) &&
        (!selectedVariantSize || String(v.size || "").trim() === selectedVariantSize) &&
        (!selectedVariantColor || String(v.color || "").trim() === selectedVariantColor) &&
        (!selectedConfig || String(v.configuration || "").trim() === selectedConfig)
    );

    if (matchIndex === -1) {
      return {
        ok: false,
        code: "INVALID_VARIANT_SELECTION",
        error: `Selected variant for "${dbProduct.name}" is invalid or no longer available.`,
      };
    }

    const match = dbProduct.variants[matchIndex];
    const hasRawVariantPrice =
      match.price !== undefined && match.price !== null && match.price !== "";
    const parsedVariantPrice = hasRawVariantPrice ? Number(match.price) : NaN;
    if (hasRawVariantPrice && (!Number.isFinite(parsedVariantPrice) || parsedVariantPrice < 0)) {
      return {
        ok: false,
        code: "INVALID_PRODUCT_PRICE",
        error: `Variant pricing for "${dbProduct.name}" is invalid.`,
      };
    }

    const deltaRes = computeVariantAddOnDeltas(dbProduct, selectedColor, selectedSize);
    if (!deltaRes.ok) {
      return deltaRes;
    }

    if (hasRawVariantPrice && Number.isFinite(parsedVariantPrice) && parsedVariantPrice > 0) {
      unitPrice = parsedVariantPrice;
    } else {
      // Price 0 or omitted on a matrix variant falls back to basePrice + add-on deltas
      unitPrice = basePrice + deltaRes.colorDelta + deltaRes.sizeDelta;
    }

    isMatrixVariant = true;
    matchedVariantKey = `variant:${matchIndex}`;
    matchedVariantIsTracked = dbProduct.isStockTracked === true;
    if (matchedVariantIsTracked) {
      matchedVariantStock =
        typeof match.stock === "number" && Number.isFinite(match.stock) && match.stock >= 0
          ? match.stock
          : 0;
    }

    variantId = match._id ? String(match._id) : null;
    variantSelection = {
      styleName: trimOrNull(match.styleName) || selectedStyle || null,
      size: trimOrNull(match.size) || selectedVariantSize || null,
      color: trimOrNull(match.color) || selectedVariantColor || null,
      configuration: trimOrNull(match.configuration) || selectedConfig || null,
      selectedColor: selectedColor || null,
      selectedStorage: selectedSize || null,
    };

    [selectedStyle, selectedVariantColor, selectedVariantSize, selectedConfig, ...deltaRes.labels]
      .filter(Boolean)
      .forEach((lbl) => selectedLabels.push(lbl));
  } else {
    const deltaRes = computeVariantAddOnDeltas(dbProduct, selectedColor, selectedSize);
    if (!deltaRes.ok) {
      return deltaRes;
    }

    if (!selectedColor && !selectedSize && explicitMatrixSelection && !hasMatrix) {
      return {
        ok: false,
        code: "INVALID_VARIANT_SELECTION",
        error: `Selected variant options are not available for "${dbProduct.name}".`,
      };
    }

    selectedLabels.push(...deltaRes.labels);
    unitPrice = basePrice + deltaRes.colorDelta + deltaRes.sizeDelta;
    if (selectedColor || selectedSize) {
      variantSelection = {
        styleName: null,
        size: null,
        color: null,
        configuration: null,
        selectedColor: selectedColor || null,
        selectedStorage: selectedSize || null,
      };
    }
  }

  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    return {
      ok: false,
      code: "INVALID_PRODUCT_PRICE",
      error: `Computed price for "${dbProduct.name}" is invalid.`,
    };
  }

  return {
    ok: true,
    unitPrice,
    matchedVariantKey,
    matchedVariantStock,
    matchedVariantIsTracked,
    isMatrixVariant,
    variantId,
    variantSelection,
    displayName: selectedLabels.length > 0 ? `${dbProduct.name} (${selectedLabels.join(", ")})` : dbProduct.name,
  };
};

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/payment/create-order
//
// Creates a Razorpay order and saves a corresponding Order document in MongoDB.
//
// SECURITY:
//   • Requires a registered user (guest JWTs rejected)
//   • In production, demo mode is DISABLED (cannot bypass payment)
//   • Strictly authoritative server-side pricing from live Product collection
//   • Fails closed if product lookup errors or any item fails verification
// ═══════════════════════════════════════════════════════════════════════════════
const createOrder = async (req, res) => {
  try {
    if (!isRegisteredActor(req)) {
      return res.status(403).json({
        success: false,
        error: "Please sign in with a registered account to place an order.",
        code: "AUTH_GUEST_RESTRICTED",
      });
    }

    // ── Check Demo Mode vs Real Razorpay ────────────────────────────────────
    const isDemoMode = !razorpayInstance || !RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET;

    // ── SECURITY: Block demo mode in production ─────────────────────────────
    if (isDemoMode && IS_PRODUCTION && !ALLOW_DEMO_PAYMENTS) {
      console.error("[PAYMENT] ⛔ Demo mode blocked in production: Razorpay credentials not configured");
      return res.status(503).json({
        success: false,
        error: "Payment gateway is not configured. Please contact support.",
        code: "PAYMENT_NOT_CONFIGURED",
      });
    }

    // ── Reject client-supplied totals, discounts, or checkout coupons ───────
    const overrideCheck = validateNoClientPriceOverrides(req.body || {});
    if (!overrideCheck.ok) {
      return res.status(400).json({
        success: false,
        error: overrideCheck.error,
        code: overrideCheck.code,
      });
    }

    // ── Validate request body ───────────────────────────────────────────────
    const { items, shippingAddress } = req.body || {};

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Cart is empty. Please add items before checkout.",
        code: "EMPTY_CART",
      });
    }

    if (items.length > 100) {
      return res.status(400).json({
        success: false,
        error: "Cart cannot contain more than 100 line items.",
        code: "TOO_MANY_ITEMS",
      });
    }

    // ── Strict item identifier, override & quantity validation ──────────────
    const normalizedItems = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return res.status(400).json({
          success: false,
          error: `Invalid item at position ${i + 1}.`,
          code: "INVALID_ITEM",
        });
      }

      for (const overrideField of FORBIDDEN_ITEM_OVERRIDE_FIELDS) {
        if (item[overrideField] !== undefined && item[overrideField] !== null) {
          return res.status(400).json({
            success: false,
            error: `Client-supplied item field "${overrideField}" is not permitted.`,
            code: "CLIENT_PRICE_OVERRIDE_FORBIDDEN",
          });
        }
      }

      const rawId =
        typeof item.productId === "string" && item.productId.trim()
          ? item.productId.trim()
          : typeof item.id === "string" && item.id.trim()
            ? item.id.trim()
            : "";

      if (!rawId || rawId.toLowerCase() === "unknown") {
        return res.status(400).json({
          success: false,
          error: `Item at position ${i + 1} is missing a verified product identifier.`,
          code: "PRODUCT_ID_REQUIRED",
        });
      }

      if (!OBJECT_ID_HEX_REGEX.test(rawId) || !mongoose.Types.ObjectId.isValid(rawId)) {
        return res.status(400).json({
          success: false,
          error: `Invalid product identifier for item at position ${i + 1}.`,
          code: "INVALID_PRODUCT_ID",
        });
      }

      if (
        typeof item.qty !== "number" ||
        !Number.isInteger(item.qty) ||
        item.qty < 1 ||
        item.qty > 100
      ) {
        return res.status(400).json({
          success: false,
          error: `Invalid quantity for item at position ${i + 1}. Quantity must be an integer between 1 and 100.`,
          code: "INVALID_QUANTITY",
        });
      }

      normalizedItems.push({ ...item, productId: rawId });
    }

    // ── Authoritative Fail-Closed MongoDB Lookup ────────────────────────────
    const uniqueProductIds = [...new Set(normalizedItems.map((i) => i.productId))];
    let products;
    try {
      products = await Product.find({ _id: { $in: uniqueProductIds } }).lean();
    } catch (dbErr) {
      console.error(`[PAYMENT] ⛔ Product lookup failed (fail-closed): ${dbErr.message}`);
      return res.status(503).json({
        success: false,
        error: "Unable to verify product pricing right now. Please try again shortly.",
        code: "PRODUCT_LOOKUP_FAILED",
      });
    }

    const dbProducts = {};
    for (const p of products || []) {
      dbProducts[String(p._id)] = p;
    }

    // ── Verify every item, compute authoritative price & aggregate stock ────
    const validatedItems = [];
    const qtyByProduct = {};
    const qtyByVariant = {};

    for (const item of normalizedItems) {
      const dbProduct = dbProducts[item.productId];
      if (!dbProduct) {
        console.warn(
          `[PAYMENT] ⛔ Product ID ${item.productId} not found in catalog | User: ${req.user.email}`
        );
        return res.status(400).json({
          success: false,
          error: `Product could not be verified in catalog. Please refresh your cart and try again.`,
          code: "PRODUCT_NOT_VERIFIED",
        });
      }

      const resolved = resolveAuthoritativeItem(dbProduct, item);
      if (!resolved.ok) {
        return res.status(400).json({
          success: false,
          error: resolved.error,
          code: resolved.code,
        });
      }

      if (resolved.isMatrixVariant) {
        if (resolved.matchedVariantIsTracked && resolved.matchedVariantKey) {
          const vk = `${item.productId}:${resolved.matchedVariantKey}`;
          qtyByVariant[vk] = (qtyByVariant[vk] || 0) + item.qty;
          const availVariantStock =
            typeof resolved.matchedVariantStock === "number" ? resolved.matchedVariantStock : 0;
          if (availVariantStock < qtyByVariant[vk]) {
            return res.status(400).json({
              success: false,
              error: `Selected variant of "${dbProduct.name}" has only ${availVariantStock} unit(s) available.`,
              code: "INSUFFICIENT_STOCK",
            });
          }
        }
      } else {
        qtyByProduct[item.productId] = (qtyByProduct[item.productId] || 0) + item.qty;
        const trackedParentStock =
          typeof dbProduct.stock === "number" && Number.isFinite(dbProduct.stock)
            ? dbProduct.stock
            : dbProduct.isStockTracked === true
            ? 0
            : null;
        if (trackedParentStock !== null && trackedParentStock < qtyByProduct[item.productId]) {
          console.warn(
            `[PAYMENT] ⚠️ Insufficient stock for "${dbProduct.name}": ` +
            `requested=${qtyByProduct[item.productId]}, available=${trackedParentStock}`
          );
          return res.status(400).json({
            success: false,
            error: `"${dbProduct.name}" has only ${trackedParentStock} unit(s) available. Please reduce quantity.`,
            code: "INSUFFICIENT_STOCK",
          });
        }
      }

      if (
        item.priceINR !== undefined &&
        item.priceINR !== null &&
        Number.isFinite(Number(item.priceINR)) &&
        Math.abs(resolved.unitPrice - Number(item.priceINR)) > 0.01
      ) {
        console.warn(
          `[PAYMENT] ⚠️ Client price mismatch for "${dbProduct.name}" (${item.productId}): ` +
          `client=${item.priceINR}, DB=${resolved.unitPrice} — overriding with authoritative DB price`
        );
      }

      validatedItems.push({
        productId: item.productId,
        name: resolved.displayName || dbProduct.name,
        brand: dbProduct.brand || "",
        category: dbProduct.category || "",
        priceINR: resolved.unitPrice,
        qty: item.qty,
        imageUrl: dbProduct.imageUrl || (Array.isArray(dbProduct.imageUrls) ? dbProduct.imageUrls[0] : "") || "",
        variantId: resolved.variantId || null,
        variantSelection: resolved.variantSelection || undefined,
      });
    }

    const subtotalINR = validatedItems.reduce(
      (sum, item) => sum + item.priceINR * item.qty, 0
    );
    const taxINR = Math.round(subtotalINR * 0.18); // 18% GST
    const totalINR = subtotalINR + taxINR;

    const amountPaise = Math.round(subtotalINR * 100);
    const taxPaise = Math.round(taxINR * 100);
    const totalPaise = Math.round(totalINR * 100);

    // ── Razorpay minimum amount check (₹1 = 100 paise) ─────────────────────
    if (totalPaise < 100) {
      return res.status(400).json({
        success: false,
        error: "Order total must be at least ₹1.",
        code: "AMOUNT_TOO_LOW",
      });
    }

    // ── Verified Registered User Metadata ──────────────────────────────────
    const userEmail = (
      req.user.email ||
      (req.user.phone ? `${req.user.phone}@ambience.phone` : "")
    ).toLowerCase().trim();

    if (!userEmail) {
      return res.status(400).json({
        success: false,
        error: "Account email or phone is required before checkout.",
        code: "USER_CONTACT_REQUIRED",
      });
    }

    const orderUserId = req.user._id;

    // ── Create Razorpay order (or Demo Order) ───────────────────────────────
    let razorpayOrderId;
    if (isDemoMode) {
      razorpayOrderId = `demo_order_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    } else {
      try {
        const razorpayOrder = await razorpayInstance.orders.create({
          amount: totalPaise,
          currency: "INR",
          receipt: `amb_${Date.now()}`,
          notes: {
            userEmail: userEmail,
            itemCount: items.length.toString(),
          },
        });
        razorpayOrderId = razorpayOrder.id;
      } catch (rzpErr) {
        console.error("[PAYMENT] ❌ Razorpay orders.create failed:", rzpErr);
        const rzpStatus = rzpErr?.statusCode || rzpErr?.status || rzpErr?.status_code || rzpErr?.response?.status || 500;
        const rzpDesc = rzpErr?.error?.description || rzpErr?.message || (typeof rzpErr === "string" ? rzpErr : "Razorpay gateway error");
        const isAuthError =
          rzpStatus === 401 ||
          rzpStatus === 403 ||
          rzpErr?.statusCode === 401 ||
          rzpErr?.statusCode === 403 ||
          rzpDesc.toLowerCase().includes("does not exist") ||
          rzpDesc.toLowerCase().includes("authentication") ||
          rzpDesc.toLowerCase().includes("unauthorized") ||
          rzpDesc.toLowerCase().includes("key_id");

        const clientMessage = isAuthError
          ? "Payment gateway authentication failed. Please contact support."
          : "Payment gateway error. Please try again.";
        const clientCode = isAuthError ? "GATEWAY_AUTH_ERROR" : "RAZORPAY_ERROR";

        return res.status(isAuthError ? 401 : (rzpStatus >= 400 && rzpStatus < 600 ? rzpStatus : 502)).json({
          success: false,
          error: clientMessage,
          code: clientCode,
          details: rzpDesc,
        });
      }
    }

    // ── Save Order to MongoDB (status: Pending) ─────────────────────────────
    const order = new Order({
      user: orderUserId,
      userEmail: userEmail,
      items: validatedItems.map((item) => ({
        productId: item.productId,
        name: item.name,
        brand: item.brand || "",
        category: item.category || "",
        priceINR: item.priceINR,
        qty: item.qty,
        imageUrl: item.imageUrl || item.image || "",
        variantId: item.variantId || null,
        ...(item.variantSelection ? { variantSelection: item.variantSelection } : {}),
      })),
      amount: amountPaise,
      taxAmount: taxPaise,
      totalAmount: totalPaise,
      currency: "INR",
      razorpay_order_id: razorpayOrderId,
      paymentStatus: "Pending",
      orderStatus: "Confirmed",
      shippingAddress: shippingAddress || null,
    });

    try {
      await order.save();
    } catch (saveErr) {
      console.error("[PAYMENT] ❌ Order save failed:", saveErr);
      const isValidation = saveErr.name === "ValidationError" || saveErr.name === "CastError";
      return res.status(isValidation ? 400 : 500).json({
        success: false,
        error: isValidation ? `Order data error: ${saveErr.message}` : "Failed to create order record. Please try again.",
        code: isValidation ? "ORDER_VALIDATION_ERROR" : "ORDER_CREATION_FAILED",
        details: saveErr.message,
      });
    }

    console.log(
      `[PAYMENT] ✅ Order created: ${order.orderId} | ` +
      `Order: ${razorpayOrderId} | ` +
      `Amount: ₹${totalINR} | User: ${userEmail}`
    );

    // ── Return order details to frontend ────────────────────────────────────
    return res.status(201).json({
      success: true,
      order_id: razorpayOrderId,
      amount: totalPaise,
      currency: "INR",
      key_id: RAZORPAY_KEY_ID || "demo_key",
      orderId: order.orderId,
    });
  } catch (error) {
    const errorDetail = error?.error?.description || error?.message || (typeof error === "string" ? error : "Unknown error");
    console.error(`[PAYMENT] ❌ Error creating order: ${errorDetail}`);

    const statusCode =
      error?.statusCode ||
      error?.status ||
      error?.status_code ||
      error?.error?.status_code ||
      error?.response?.status;

    // Razorpay API errors with status code
    if (statusCode || error.statusCode) {
      const codeNum = statusCode || error.statusCode;
      const isAuth =
        codeNum === 401 ||
        codeNum === 403 ||
        error.statusCode === 401 ||
        error.statusCode === 403 ||
        errorDetail.toLowerCase().includes("authentication") ||
        errorDetail.toLowerCase().includes("unauthorized") ||
        errorDetail.toLowerCase().includes("does not exist") ||
        errorDetail.toLowerCase().includes("key_id");

      const clientMessage = isAuth
        ? "Payment gateway authentication failed. Please contact support."
        : "Payment gateway error. Please try again.";
      const clientCode = isAuth
        ? "GATEWAY_AUTH_ERROR"
        : "RAZORPAY_ERROR";

      return res.status(codeNum >= 400 && codeNum < 600 ? codeNum : 500).json({
        success: false,
        error: clientMessage,
        code: clientCode,
        details: errorDetail,
      });
    }

    if (error && (error.name === "ValidationError" || error.name === "CastError")) {
      return res.status(400).json({
        success: false,
        error: `Order validation failed: ${error.message}`,
        code: "ORDER_VALIDATION_ERROR",
        details: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to create payment order. Please try again.",
      code: "ORDER_CREATION_FAILED",
      details: errorDetail,
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/payment/verify
//
// Verifies the Razorpay payment signature using HMAC-SHA256.
// This MUST happen server-side — the frontend NEVER computes hashes.
//
// SECURITY ENHANCEMENTS:
//   • Idempotency guard — if order is already "Success", returns existing result
//   • Demo mode blocked in production
//   • Uses crypto.timingSafeEqual to prevent timing attacks
//
// Verification formula:
//   expected = HMAC-SHA256(razorpay_order_id + "|" + razorpay_payment_id, KEY_SECRET)
//   valid = (expected === razorpay_signature)
// ═══════════════════════════════════════════════════════════════════════════════
const verifyPayment = async (req, res) => {
  try {
    if (!isRegisteredActor(req)) {
      return res.status(403).json({
        success: false,
        error: "Please sign in with a registered account to verify payment.",
        code: "AUTH_GUEST_RESTRICTED",
      });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    // ── Validate required fields ────────────────────────────────────────────
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: "Missing payment verification data.",
        code: "MISSING_PAYMENT_DATA",
      });
    }

    const isDemoMode = razorpay_order_id.startsWith("demo_order_");

    // ── SECURITY: Block demo verification in production ─────────────────────
    if (isDemoMode && IS_PRODUCTION && !ALLOW_DEMO_PAYMENTS) {
      console.error(
        `[PAYMENT] ⛔ Demo payment verification BLOCKED in production | ` +
        `IP: ${req.ip} | User: ${req.user.email}`
      );
      return res.status(400).json({
        success: false,
        error: "Demo payments are not allowed in production.",
        code: "DEMO_BLOCKED",
      });
    }

    // ── Guard: Razorpay must be configured (if not demo) ────────────────────
    if (!isDemoMode && !RAZORPAY_KEY_SECRET) {
      return res.status(503).json({
        success: false,
        error: "Payment verification service is not configured.",
        code: "PAYMENT_NOT_CONFIGURED",
      });
    }

    // ── Find and authorize the order in MongoDB ────────────────────────────
    if (!req.user?._id || !mongoose.Types.ObjectId.isValid(req.user._id)) {
      return res.status(401).json({
        success: false,
        error: "Authenticated account identity is required.",
        code: "AUTH_REQUIRED",
      });
    }

    let order = await Order.findOne({ razorpay_order_id, user: req.user._id });
    if (!order) {
      const candidate = await Order.findOne({ razorpay_order_id });
      if (!candidate) {
        console.warn(`[PAYMENT] ⚠️ Order not found for verification: ${razorpay_order_id}`);
        return res.status(404).json({
          success: false,
          error: "Order not found.",
          code: "ORDER_NOT_FOUND",
        });
      }
      if (!isOrderOwnedByCaller(candidate, req.user)) {
        return res.status(403).json({
          success: false,
          error: "Access denied. You do not own this order.",
          code: "ORDER_ACCESS_DENIED",
        });
      }
      order = candidate;
    } else if (!isOrderOwnedByCaller(order, req.user)) {
      return res.status(403).json({
        success: false,
        error: "Access denied. You do not own this order.",
        code: "ORDER_ACCESS_DENIED",
      });
    }

    // ── IDEMPOTENCY GUARD: Already processed? Return or check conflicts ──────
    if (order.paymentStatus === "Success") {
      if (order.razorpay_payment_id && order.razorpay_payment_id !== razorpay_payment_id) {
        await Order.updateOne(
          { _id: order._id },
          {
            $set: { requiresReconciliation: true },
            $push: {
              paymentConflicts: {
                paymentId: razorpay_payment_id,
                event: "verifyPayment",
                reason: `Conflicting payment_id presented on already-paid order (original: ${order.razorpay_payment_id})`,
              },
            },
          }
        );
        return res.status(409).json({
          success: false,
          error: "Order is already settled with a different payment reference.",
          code: "PAYMENT_CONFLICT",
        });
      }
      console.log(
        `[PAYMENT] ℹ️ Duplicate verification for already-paid order: ${order.orderId} | ` +
        `User: ${req.user.email || req.user.phone || req.user._id} — returning existing result`
      );
      if (
        order.orderStatus !== "Cancelled" &&
        (!order.inventoryDecremented || !order.confirmationEmailSent || !order.adminNotificationEmailSent)
      ) {
        await processPaymentSideEffects(order);
      }
      return res.status(200).json({
        success: true,
        message: "Payment already verified.",
        order: order.toSafeObject(),
      });
    }

    let isSignatureValid = false;

    if (isDemoMode) {
      // Automatically approve demo mode payments (dev only)
      isSignatureValid = true;
    } else {
      // ── Server-side signature verification (HMAC-SHA256) ────────────────────
      const body = razorpay_order_id + "|" + razorpay_payment_id;
      const expectedSignature = crypto
        .createHmac("sha256", RAZORPAY_KEY_SECRET)
        .update(body)
        .digest("hex");

      try {
        isSignatureValid = crypto.timingSafeEqual(
          Buffer.from(expectedSignature, "hex"),
          Buffer.from(razorpay_signature, "hex")
        );
      } catch (bufferErr) {
        // Buffer length mismatch → invalid signature
        isSignatureValid = false;
      }
    }

    if (order.orderStatus === "Cancelled") {
      if (isSignatureValid) {
        await Order.updateOne(
          { _id: order._id },
          {
            $set: {
              requiresRefundReview: true,
              requiresReconciliation: true,
            },
            $push: {
              paymentConflicts: {
                paymentId: razorpay_payment_id,
                event: "verifyPayment",
                reason: "Verified payment attempt arrived after order cancellation",
              },
            },
          }
        );
        return res.status(409).json({
          success: false,
          error: "This order has already been cancelled and cannot be confirmed.",
          code: "ORDER_ALREADY_CANCELLED",
        });
      }
      return res.status(400).json({
        success: false,
        error: "Payment verification failed on cancelled order.",
        code: "SIGNATURE_MISMATCH",
      });
    }

    if (isSignatureValid) {
      const invoicePatch = order.invoiceNumber ? {} : buildInvoiceFields();

      // ── ATOMIC TRANSITION GUARD ───────────────────────────────────────────
      // Atomically transition an eligible non-cancelled order from Pending OR Failed
      // to Success regardless of concurrent payment.failed racing ahead of verifyPayment.
      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          paymentStatus: { $in: ["Pending", "Failed"] },
          orderStatus: { $ne: "Cancelled" },
        },
        {
          $set: {
            razorpay_payment_id,
            razorpay_signature,
            paymentStatus: "Success",
            orderStatus: "Confirmed",
            paidAt: new Date(),
            ...invoicePatch,
          },
        },
        { new: true }
      );

      if (updatedOrder) {
        // Execute transactional inventory decrement & outbox notifications
        await processPaymentSideEffects(updatedOrder);

        console.log(
          `[PAYMENT] ✅ Payment verified: ${updatedOrder.orderId} | ` +
          `Payment: ${razorpay_payment_id} | ` +
          `Amount: ${updatedOrder.displayAmount} | User: ${req.user.email || req.user.phone || req.user._id}`
        );

        return res.status(200).json({
          success: true,
          message: "Payment verified successfully!",
          order: updatedOrder.toSafeObject(),
        });
      } else {
        // Order was already confirmed (e.g. by concurrent webhook)
        console.log(
          `[PAYMENT] ℹ️ Concurrent verification: order ${order.orderId} was already confirmed. Skipping duplicate transition.`
        );
        const freshOrder = await Order.findById(order._id);

        if (freshOrder && freshOrder.razorpay_payment_id && freshOrder.razorpay_payment_id !== razorpay_payment_id) {
          await Order.updateOne(
            { _id: freshOrder._id },
            {
              $set: { requiresReconciliation: true },
              $push: {
                paymentConflicts: {
                  paymentId: razorpay_payment_id,
                  event: "verifyPayment",
                  reason: `Concurrent verify conflict (existing: ${freshOrder.razorpay_payment_id})`,
                },
              },
            }
          );
          return res.status(409).json({
            success: false,
            error: "Order already settled under a different payment ID.",
            code: "PAYMENT_CONFLICT",
          });
        }

        // Crash-recovery: If previous thread crashed before completing side-effects, recover them now!
        if (
          freshOrder &&
          freshOrder.orderStatus !== "Cancelled" &&
          (!freshOrder.inventoryDecremented || !freshOrder.confirmationEmailSent || !freshOrder.adminNotificationEmailSent)
        ) {
          console.log(`[PAYMENT] 🔄 Recovering incomplete side-effects for order: ${freshOrder.orderId}`);
          await processPaymentSideEffects(freshOrder);
        }

        return res.status(200).json({
          success: true,
          message: "Payment already verified.",
          order: freshOrder ? freshOrder.toSafeObject() : order.toSafeObject(),
        });
      }
    } else {
      if (order.paymentStatus === "Failed") {
        return res.status(400).json({
          success: false,
          error: "This payment has already been marked as failed.",
          code: "PAYMENT_ALREADY_FAILED",
        });
      }

      // ── FAILED: Signature mismatch ────────────────────────────────────────
      await Order.updateOne(
        { _id: order._id, paymentStatus: "Pending" },
        {
          $set: {
            paymentStatus: "Failed",
            lastPaymentFailure: {
              paymentId: razorpay_payment_id,
              code: "SIGNATURE_MISMATCH",
              description: "Invalid Razorpay signature",
              at: new Date(),
            },
          },
        }
      );

      console.error(
        `[PAYMENT] ⛔ Signature verification FAILED: ${razorpay_order_id} | ` +
        `IP: ${req.ip} | User: ${req.user.email || req.user.phone || req.user._id}`
      );

      return res.status(400).json({
        success: false,
        error: "Payment verification failed. Signature mismatch.",
        code: "SIGNATURE_MISMATCH",
      });
    }
  } catch (error) {
    console.error("[PAYMENT] ❌ Error verifying payment:", error.message);

    return res.status(500).json({
      success: false,
      error: "Payment verification failed. Please contact support.",
      code: "VERIFICATION_ERROR",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// Transactional Email Helpers (Production-Grade & Idempotent)
// ═══════════════════════════════════════════════════════════════════════════════

const sendAdminOrderNotification = async (order) => {
  if (!order || order.adminNotificationEmailSent) return false;
  const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL || process.env.GMAIL_USER;
  if (!adminEmail || !adminEmail.includes("@")) return false;

  const itemsHtml = (order.items || [])
    .map((i) => `<li>${i.name} × ${i.qty} — ₹${((i.priceINR * i.qty)).toLocaleString("en-IN")}</li>`)
    .join("");
  const addr = order.shippingAddress;
  const addrStr = addr
    ? `${addr.street ? addr.street + ', ' : ''}${addr.city || ''}, ${addr.state || ''} ${addr.zip || ''}, ${addr.country || 'India'}`
    : "Not provided";

  const outRes = await enqueueAndDispatchOrderNotification({
    order,
    type: "adminNewOrder",
    recipient: adminEmail,
    subject: `[AMBIENCE OPS] New Paid Order: ${order.orderId} (₹${(order.totalAmount / 100).toLocaleString("en-IN")})`,
    html: `
      <h2>New Customer Order Placed</h2>
      <p><strong>Order ID:</strong> ${order.orderId}</p>
      <p><strong>Customer Email:</strong> ${order.userEmail}</p>
      <p><strong>Payment Status:</strong> ${order.paymentStatus} (Razorpay Payment ID: ${order.razorpay_payment_id || 'N/A'})</p>
      <p><strong>Total Amount:</strong> ₹${(order.totalAmount / 100).toLocaleString("en-IN")}</p>
      <p><strong>Items:</strong></p>
      <ul>${itemsHtml}</ul>
      <p><strong>Shipping Address:</strong><br />${addrStr}</p>
      <p><a href="${process.env.FRONTEND_URL || "https://ambience-fronten.vercel.app"}/admin">Go to Admin Dashboard</a></p>
    `,
    logLabel: "Admin New Order Notification",
    orderFlagField: "adminNotificationEmailSent",
  });
  return Boolean(outRes.sent);
};

const sendOrderShippingEmail = async (order) => {
  if (!order || order.shippingEmailSent || !order.userEmail) return false;
  const itemsHtml = (order.items || [])
    .map((i) => `<li>${i.name} × ${i.qty}</li>`)
    .join("");

  const trackingHtml = order.trackingNumber
    ? `<p><strong>Carrier:</strong> ${order.carrier || 'Standard Courier'}<br />
          <strong>Tracking / AWB Number:</strong> ${order.trackingNumber}<br />
          ${order.trackingUrl ? `<strong>Tracking Link:</strong> <a href="${order.trackingUrl}" target="_blank" rel="noopener noreferrer">${order.trackingUrl}</a>` : ''}
       </p>`
    : `<p>Your parcel has been dispatched via ${order.carrier || 'our courier partner'}. Live status can be viewed in your account.</p>`;

  const outRes = await enqueueAndDispatchOrderNotification({
    order,
    type: "shipping",
    recipient: order.userEmail,
    subject: `Dispatched: Your Ambience Order ${order.orderId} Is on Its Way!`,
    html: `
      <h2>Your Ambience Order Has Shipped!</h2>
      <p>Great news! Your order <strong>${order.orderId}</strong> has been packaged and handed over to our delivery partner.</p>
      ${trackingHtml}
      <h3>Order Items:</h3>
      <ul>${itemsHtml}</ul>
      <p>You can track the shipment journey live anytime on your <a href="${process.env.FRONTEND_URL || "https://ambience-fronten.vercel.app"}/orders">My Orders</a> page.</p>
      <p>Thank you for shopping with Ambience.</p>
    `,
    logLabel: "Order Shipping Email",
    orderFlagField: "shippingEmailSent",
  });
  return Boolean(outRes.sent);
};

const sendOrderDeliveredEmail = async (order) => {
  if (!order || order.deliveryEmailSent || !order.userEmail) return false;
  const itemsHtml = (order.items || [])
    .map((i) => `<li>${i.name} × ${i.qty}</li>`)
    .join("");

  const outRes = await enqueueAndDispatchOrderNotification({
    order,
    type: "delivery",
    recipient: order.userEmail,
    subject: `Delivered: Your Ambience Order ${order.orderId}`,
    html: `
      <h2>Your Order Has Been Delivered!</h2>
      <p>Your order <strong>${order.orderId}</strong> has been marked as delivered.</p>
      <h3>Delivered Items:</h3>
      <ul>${itemsHtml}</ul>
      <p>We hope you love your selection! If you need any assistance, reach out via <a href="${process.env.FRONTEND_URL || "https://ambience-fronten.vercel.app"}/account?tab=support">VIP Support</a>.</p>
      <p>Warm regards,<br />The Ambience Team</p>
    `,
    logLabel: "Order Delivered Email",
    orderFlagField: "deliveryEmailSent",
  });
  return Boolean(outRes.sent);
};

const sendOrderCancellationEmail = async (order) => {
  if (!order || order.cancellationEmailSent || !order.userEmail) return false;
  const refundFormatted = (order.refundAmount || order.totalAmount)
    ? `₹${((order.refundAmount || order.totalAmount) / 100).toLocaleString("en-IN")}`
    : "₹0";

  const refundText = order.paymentStatus === "Success"
    ? `<p><strong>Refund Status:</strong> ${order.refundStatus || "Initiated"}<br />
          <strong>Refund Amount:</strong> ${refundFormatted}<br />
          ${order.refundId ? `<strong>Refund ID:</strong> ${order.refundId}<br />` : ''}
          <em>Note: Gateway refunds are processed back to your original payment method within 5–7 business days.</em>
       </p>`
    : `<p>Payment was not captured for this order; no charge was incurred.</p>`;

  const outRes = await enqueueAndDispatchOrderNotification({
    order,
    type: "cancellation",
    recipient: order.userEmail,
    subject: `Order Cancelled: ${order.orderId} — Ambience`,
    html: `
      <h2>Order Cancellation Notice</h2>
      <p>Your order <strong>${order.orderId}</strong> has been cancelled.</p>
      <p><strong>Reason:</strong> ${order.cancellationReason || "Cancellation requested"}</p>
      ${refundText}
      <p>If you have any questions, please contact our concierge via your <a href="${process.env.FRONTEND_URL || "https://ambience-fronten.vercel.app"}/account?tab=support">Ambience Account</a>.</p>
    `,
    logLabel: "Order Cancellation Email",
    orderFlagField: "cancellationEmailSent",
  });
  return Boolean(outRes.sent);
};

// ═══════════════════════════════════════════════════════════════════════════════
// Helper: processPaymentSideEffects
//
// Executes or recovers payment confirmation side-effects:
//  1. Transactional per-item inventory decrement (Product + InventoryOperation
//     + Order.items[].inventoryState + inventoryDecremented committed atomically).
//  2. Outbox notification work created strictly AFTER the inventory transaction
//     commits, with short-lived leases and retryable failure tracking.
// ═══════════════════════════════════════════════════════════════════════════════
const executeTransactionalInventoryDecrement = async (order) => {
  if (!order || !order._id) {
    throw new Error("Order identity is required for transactional inventory decrement.");
  }

  return await runWithMongoTransaction(async (session) => {
    const txOrder = await Order.findById(order._id).session(session);
    if (!txOrder) {
      throw new Error(`Order ${order._id} not found inside inventory transaction.`);
    }

    if (txOrder.orderStatus === "Cancelled") {
      return { inventoryUpdated: false, skippedCancelled: true, order: txOrder };
    }

    if (txOrder.inventoryDecremented === true) {
      return { inventoryUpdated: false, alreadyDecremented: true, order: txOrder };
    }

    const shortfallItems = Array.isArray(txOrder.inventoryShortfallDetails)
      ? [...txOrder.inventoryShortfallDetails]
      : [];
    let hasShortfall = Boolean(txOrder.inventoryShortfall);

    for (let idx = 0; idx < txOrder.items.length; idx++) {
      const item = txOrder.items[idx];
      const operationKey = `decrement:${String(txOrder._id)}:${idx}`;

      const existingOp = await InventoryOperation.findOne({ operationKey }).session(session);
      if (existingOp || ["decremented", "untracked", "shortfall"].includes(item.inventoryState)) {
        if (existingOp) {
          item.inventoryTarget = existingOp.inventoryTarget;
          item.inventoryState =
            existingOp.inventoryTarget === "untracked"
              ? "untracked"
              : existingOp.inventoryTarget === "shortfall"
              ? "shortfall"
              : "decremented";
        }
        continue;
      }

      let target = "shortfall";
      let nextState = "shortfall";

      if (item.productId && mongoose.Types.ObjectId.isValid(item.productId)) {
        const variantMatch = buildVariantElemMatch(item);

        if (variantMatch) {
          // Variant-level atomic decrement — NEVER decrement parent Product.stock
          const variantUpdateRes = await Product.updateOne(
            {
              _id: item.productId,
              isStockTracked: true,
              variants: {
                $elemMatch: {
                  ...variantMatch,
                  stock: { $gte: item.qty },
                },
              },
            },
            {
              $inc: {
                "variants.$.stock": -item.qty,
                soldCount: item.qty,
              },
            },
            { session }
          );

          if (variantUpdateRes.matchedCount > 0) {
            target = "variant";
            nextState = "decremented";
          } else {
            const untrackedVariantRes = await Product.updateOne(
              {
                _id: item.productId,
                isStockTracked: { $ne: true },
                variants: { $elemMatch: variantMatch },
              },
              { $inc: { soldCount: item.qty } },
              { session }
            );

            if (untrackedVariantRes.matchedCount > 0) {
              target = "untracked";
              nextState = "untracked";
            } else {
              const currentProd = await Product.findById(item.productId)
                .select("isStockTracked variants name")
                .session(session)
                .lean();
              const matchedVar = Array.isArray(currentProd?.variants)
                ? currentProd.variants.find((v) => isVariantDocMatch(v, item))
                : null;
              const availVarStock =
                typeof matchedVar?.stock === "number" && Number.isFinite(matchedVar.stock)
                  ? matchedVar.stock
                  : 0;
              console.warn(
                `[INVENTORY] ⚠️ Variant stock exhausted/unavailable for "${item.name}" (ID: ${item.productId}). ` +
                `Available: ${availVarStock}, Requested: ${item.qty}. Oversell prevented.`
              );
              target = "shortfall";
              nextState = "shortfall";
              hasShortfall = true;
              shortfallItems.push({
                productId: item.productId,
                variantId: item.variantId || null,
                name: item.name,
                requestedQty: item.qty,
                availableStock: availVarStock,
              });
            }
          }
        } else {
          // Product-level atomic decrement: only decrement if stock >= requested quantity
          const updateRes = await Product.updateOne(
            { _id: item.productId, stock: { $gte: item.qty } },
            { $inc: { stock: -item.qty, soldCount: item.qty } },
            { session }
          );

          if (updateRes.matchedCount > 0) {
            target = "product";
            nextState = "decremented";
          } else {
            // Check if product is untracked (stock === null and not marked stock-tracked)
            const untrackedRes = await Product.updateOne(
              { _id: item.productId, stock: null, isStockTracked: { $ne: true } },
              { $inc: { soldCount: item.qty } },
              { session }
            );

            if (untrackedRes.matchedCount > 0) {
              target = "untracked";
              nextState = "untracked";
            } else {
              const currentProd = await Product.findById(item.productId)
                .select("stock name")
                .session(session)
                .lean();
              console.warn(
                `[INVENTORY] ⚠️ Stock exhausted by concurrent order for "${item.name}" (ID: ${item.productId}). ` +
                `Available: ${currentProd?.stock ?? 0}, Requested: ${item.qty}. Oversell prevented.`
              );
              target = "shortfall";
              nextState = "shortfall";
              hasShortfall = true;
              shortfallItems.push({
                productId: item.productId,
                name: item.name,
                requestedQty: item.qty,
                availableStock: currentProd?.stock ?? 0,
              });
            }
          }
        }
      } else {
        target = "shortfall";
        nextState = "shortfall";
        hasShortfall = true;
        shortfallItems.push({
          productId: item.productId || "missing",
          name: item.name,
          requestedQty: item.qty,
          availableStock: 0,
        });
      }

      await InventoryOperation.create(
        [
          {
            operationKey,
            order: txOrder._id,
            itemIndex: idx,
            operationType: "decrement",
            productId: String(item.productId || "invalid"),
            variantId: item.variantId || null,
            qty: item.qty || 1,
            inventoryTarget: target,
            status: "committed",
          },
        ],
        { session }
      );

      item.inventoryTarget = target;
      item.inventoryState = nextState;
    }

    const allTerminal = txOrder.items.every((it) =>
      ["decremented", "untracked", "shortfall"].includes(it.inventoryState)
    );
    if (!allTerminal) {
      throw new Error(`Order ${txOrder.orderId} items failed to reach terminal inventory states.`);
    }

    txOrder.inventoryDecremented = true;
    if (hasShortfall) {
      txOrder.inventoryShortfall = true;
      txOrder.inventoryShortfallDetails = shortfallItems;
    }
    await txOrder.save({ session });

    return { inventoryUpdated: true, order: txOrder };
  });
};

const processPaymentSideEffects = async (order) => {
  if (!order || !order._id) {
    throw new Error("Order document is required for payment side-effects.");
  }

  let inventoryUpdated = false;
  let emailSent = false;
  let latestOrder = order;

  // ── 1. TRANSACTIONAL INVENTORY DECREMENT ──────────────────────────────────
  if (!order.inventoryDecremented) {
    const txRes = await executeTransactionalInventoryDecrement(order);
    inventoryUpdated = Boolean(txRes?.inventoryUpdated);
    if (txRes?.order) {
      latestOrder = txRes.order;
      order.inventoryDecremented = txRes.order.inventoryDecremented;
      order.inventoryShortfall = txRes.order.inventoryShortfall;
      order.inventoryShortfallDetails = txRes.order.inventoryShortfallDetails;
      order.items = txRes.order.items;
    }
  }

  // Never dispatch confirmation notifications for cancelled orders
  if (latestOrder.orderStatus === "Cancelled") {
    return { success: true, inventoryUpdated, emailSent };
  }

  // ── 2. CONFIRMATION EMAIL (Created AFTER transaction commits, leased outbox) ──
  if (!latestOrder.confirmationEmailSent && latestOrder.userEmail) {
    const itemsHtml = (latestOrder.items || [])
      .map((i) => `<li>${i.name} × ${i.qty} — ₹${((i.priceINR * i.qty)).toLocaleString("en-IN")}</li>`)
      .join("");

    const confOut = await enqueueAndDispatchOrderNotification({
      order: latestOrder,
      type: "confirmation",
      recipient: latestOrder.userEmail,
      subject: `Order Confirmed: ${latestOrder.orderId} — Ambience`,
      html: `
        <h2>Thank you for your purchase from Ambience!</h2>
        <p>Your order <strong>${latestOrder.orderId}</strong> has been successfully placed and confirmed.</p>
        <p><strong>Total Amount:</strong> ₹${(latestOrder.totalAmount / 100).toLocaleString("en-IN")}</p>
        <h3>Purchased Items:</h3>
        <ul>${itemsHtml}</ul>
        <p>You can track your order status live in your <a href="${process.env.FRONTEND_URL || "https://ambience-fronten.vercel.app"}/orders">My Orders</a> dashboard.</p>
      `,
      logLabel: "Order Confirmation Email",
      orderFlagField: "confirmationEmailSent",
    });
    emailSent = Boolean(confOut.sent);
    order.confirmationEmailSent = latestOrder.confirmationEmailSent;
  }

  // ── 3. ADMIN NOTIFICATION EMAIL (Created AFTER transaction commits) ───────
  if (!latestOrder.adminNotificationEmailSent) {
    await sendAdminOrderNotification(latestOrder);
    order.adminNotificationEmailSent = latestOrder.adminNotificationEmailSent;
  }

  return { success: true, inventoryUpdated, emailSent };
};

// ═══════════════════════════════════════════════════════════════════════════════
// Helper: restoreOrderInventoryAtomic
//
// Executes atomic restoration inside a MongoDB transaction:
//  • Permitted ONLY when the order's orderStatus === "Cancelled" (follows
//    actual cancellation/fulfillment rules — never auto-restocks uncancelled orders).
//  • Atomically claims inventoryDecremented: true -> false via CAS inside session.
//  • Creates unique per-item restore InventoryOperation records together with stock
//    increments inside the same transaction so retries never double-restore.
// ═══════════════════════════════════════════════════════════════════════════════
const restoreOrderInventoryAtomic = async (orderId) => {
  if (!orderId) return { restored: false, reason: "Missing order ID" };

  return await runWithMongoTransaction(async (session) => {
    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { _id: orderId, inventoryDecremented: true, orderStatus: "Cancelled" }
      : { orderId: orderId, inventoryDecremented: true, orderStatus: "Cancelled" };

    // DURABLE ATOMIC CLAIM inside transaction: only cancelled orders with decremented stock can restore
    const claimedOrder = await Order.findOneAndUpdate(
      query,
      {
        $set: {
          inventoryDecremented: false,
          stockRestoredAt: new Date(),
        },
      },
      { new: true, session }
    );

    if (!claimedOrder) {
      const existingCheck = await Order.findOne(
        mongoose.Types.ObjectId.isValid(orderId) ? { _id: orderId } : { orderId }
      ).session(session);
      if (existingCheck && existingCheck.orderStatus !== "Cancelled") {
        return {
          restored: false,
          reason: `Order status is "${existingCheck.orderStatus}" (not Cancelled); automatic restocking not permitted`,
        };
      }
      return { restored: false, reason: "Inventory was not decremented or already restored" };
    }

    for (let idx = 0; idx < claimedOrder.items.length; idx++) {
      const item = claimedOrder.items[idx];
      const restoreKey = `restore:${String(claimedOrder._id)}:${idx}`;

      const existingRestoreOp = await InventoryOperation.findOne({ operationKey: restoreKey }).session(session);
      if (existingRestoreOp || item.inventoryState === "restored") {
        item.inventoryState = "restored";
        continue;
      }

      if (item.inventoryTarget === "shortfall" || item.inventoryState === "shortfall") {
        item.inventoryState = "restored";
        await InventoryOperation.create(
          [
            {
              operationKey: restoreKey,
              order: claimedOrder._id,
              itemIndex: idx,
              operationType: "restore",
              productId: String(item.productId || "invalid"),
              variantId: item.variantId || null,
              qty: item.qty || 1,
              inventoryTarget: "shortfall",
              status: "committed",
            },
          ],
          { session }
        );
        continue;
      }

      if (!item.productId || !mongoose.Types.ObjectId.isValid(item.productId)) {
        item.inventoryState = "restored";
        continue;
      }

      let restoredTarget = item.inventoryTarget || "product";

      if (item.inventoryTarget === "untracked" || item.inventoryState === "untracked") {
        restoredTarget = "untracked";
        await Product.updateOne(
          { _id: item.productId },
          { $inc: { soldCount: -item.qty } },
          { session }
        );
      } else {
        const variantMatch = buildVariantElemMatch(item);
        const shouldRestoreVariant =
          item.inventoryTarget === "variant" ||
          (!item.inventoryTarget && Boolean(variantMatch));

        if (shouldRestoreVariant && variantMatch) {
          restoredTarget = "variant";
          const restoredVar = await Product.updateOne(
            {
              _id: item.productId,
              isStockTracked: true,
              variants: { $elemMatch: variantMatch },
            },
            {
              $inc: {
                "variants.$.stock": item.qty,
                soldCount: -item.qty,
              },
            },
            { session }
          );
          if (restoredVar.matchedCount === 0) {
            await Product.updateOne(
              {
                _id: item.productId,
                isStockTracked: { $ne: true },
                variants: { $elemMatch: variantMatch },
              },
              { $inc: { soldCount: -item.qty } },
              { session }
            );
          }
        } else {
          restoredTarget = "product";
          await Product.updateOne(
            { _id: item.productId, stock: { $ne: null } },
            { $inc: { stock: item.qty, soldCount: -item.qty } },
            { session }
          );
          await Product.updateOne(
            { _id: item.productId, stock: null },
            { $inc: { soldCount: -item.qty } },
            { session }
          );
        }
      }

      await InventoryOperation.create(
        [
          {
            operationKey: restoreKey,
            order: claimedOrder._id,
            itemIndex: idx,
            operationType: "restore",
            productId: String(item.productId),
            variantId: item.variantId || null,
            qty: item.qty || 1,
            inventoryTarget: restoredTarget,
            status: "committed",
          },
        ],
        { session }
      );
      item.inventoryState = "restored";
    }

    await claimedOrder.save({ session });
    console.log(`[INVENTORY] 🔄 Atomically restored inventory (tx) for order: ${claimedOrder.orderId}`);
    return { restored: true, order: claimedOrder };
  });
};

// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/orders/my-orders
//
// Returns all authentic orders for the authenticated user, sorted by newest first.
// Demo / test orders are strictly excluded in production and by default in development
// unless explicitly requested via ?includeDemo=true in non-production environments.
// Historical order items, pricing snapshots, and invoice data are preserved even if
// products have since been removed or updated in the catalog.
// ═══════════════════════════════════════════════════════════════════════════════
const getMyOrders = async (req, res) => {
  try {
    if (!isRegisteredActor(req)) {
      return res.status(403).json({
        success: false,
        error: "Please sign in with a registered account to view orders.",
        code: "AUTH_GUEST_RESTRICTED",
      });
    }

    const isProd = IS_PRODUCTION || process.env.NODE_ENV === "production";
    const allowDemo = !isProd && req.query.includeDemo === "true";

    const filter = { user: req.user._id };

    // Strictly exclude demo/test orders from real customer order history across all demo markers
    if (!allowDemo) {
      filter.$and = [
        { razorpay_order_id: { $not: /^demo_/ } },
        {
          $or: [
            { razorpay_payment_id: null },
            { razorpay_payment_id: { $not: /^demo_/ } },
          ],
        },
        { razorpay_signature: { $ne: "demo_signature" } },
      ];
    }

    const orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .lean();

    const safeOrders = orders.map((order) => {
      const isDemo = Boolean(
        (typeof order.razorpay_order_id === "string" && order.razorpay_order_id.startsWith("demo_")) ||
        (typeof order.razorpay_payment_id === "string" && order.razorpay_payment_id.startsWith("demo_")) ||
        order.razorpay_signature === "demo_signature"
      );

      // Preserve full fidelity of historical purchased items even if removed from the catalog
      const items = (order.items || []).map((item) => ({
        productId: item.productId,
        name: item.name || "Purchased Product",
        brand: item.brand || "",
        category: item.category || "",
        priceINR: Number(item.priceINR ?? item.price ?? 0),
        qty: Number(item.qty || 1),
        imageUrl: item.imageUrl || item.image || "",
      }));

      return {
        _id: order._id,
        orderId: order.orderId,
        items,
        amount: order.amount,
        taxAmount: order.taxAmount,
        totalAmount: order.totalAmount,
        currency: order.currency || "INR",
        paymentStatus: order.paymentStatus || "Pending",
        orderStatus: order.orderStatus || "Confirmed",
        shippingAddress: order.shippingAddress || null,
        razorpay_order_id: order.razorpay_order_id,
        razorpay_payment_id: order.razorpay_payment_id,
        refundStatus: order.refundStatus || "None",
        refundAmount: order.refundAmount || 0,
        refundId: order.refundId || null,
        cancellationReason: order.cancellationReason || null,
        carrier: order.carrier || "",
        trackingNumber: order.trackingNumber || "",
        trackingUrl: order.trackingUrl || "",
        shippedAt: order.shippedAt || null,
        deliveredAt: order.deliveredAt || null,
        paidAt: order.paidAt || null,
        createdAt: order.createdAt,
        invoiceNumber: order.invoiceNumber || null,
        invoiceDate: order.invoiceDate || null,
        isDemo,
      };
    });

    // Defense-in-depth: guarantee no demo order reaches customer in production/default view
    const visibleOrders = allowDemo ? safeOrders : safeOrders.filter((order) => !order.isDemo);

    return res.status(200).json({
      success: true,
      orders: visibleOrders,
      count: visibleOrders.length,
    });
  } catch (error) {
    console.error("[ORDERS] ❌ Error fetching orders:", error.message);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch orders.",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// Shared Optimistic CAS + Lease Reservation Helpers for Refunds & Cancellations
// ═══════════════════════════════════════════════════════════════════════════════
const REFUND_LEASE_TTL_MS = 60 * 1000;

const isAmbiguousRefundGatewayError = (error) => {
  if (!error) return true;
  const status = error?.statusCode || error?.status || error?.status_code || error?.error?.status_code;
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false; // Deterministic 4xx rejection before/without executing refund
  }
  const code = String(error?.error?.code || error?.code || "").toUpperCase();
  if (code === "BAD_REQUEST_ERROR") {
    return false;
  }
  // Timeouts, socket resets, 5xx, rate-limits, or unclassified failures have unknown gateway state
  return true;
};

/**
 * Shared optimistic-CAS order mutation helper for refund ledger & reservation updates.
 * Uses __v version checks so concurrent refund webhooks / cancel-refund handlers never
 * clobber each other's refund entries or downgrade Processed refunds.
 */
const updateOrderRefundWithCas = async (orderId, buildSpecFn, maxAttempts = 6) => {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await Order.findById(orderId);
    if (!current) {
      return { updated: false, order: null, reason: "Order not found" };
    }

    const spec = buildSpecFn(current);
    if (!spec) {
      return { updated: false, order: current, skipped: true };
    }
    if (spec.abort) {
      return { updated: false, order: current, ...spec };
    }

    const versionPredicate =
      typeof current.__v === "number"
        ? { __v: current.__v }
        : { $or: [{ __v: 0 }, { __v: { $exists: false } }] };

    const filter = {
      _id: current._id,
      ...versionPredicate,
      ...(spec.extraFilter || {}),
    };

    const updateDoc = {
      ...(spec.$set ? { $set: spec.$set } : {}),
      ...(spec.$push ? { $push: spec.$push } : {}),
      $inc: { __v: 1 },
    };

    const updated = await Order.findOneAndUpdate(filter, updateDoc, { new: true });
    if (updated) {
      return { updated: true, order: updated };
    }
  }

  throw new Error(`Optimistic CAS conflict updating refund state for order ${orderId}`);
};

const acquireRefundReservation = async ({
  orderId,
  actor = "system",
  extraFilter = {},
  extraSet = {},
  cancelIfNotCancelled = false,
  cancellationReason = null,
}) => {
  const now = new Date();
  const lockHolder = `rfnd_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const leaseExpiresAt = new Date(now.getTime() + REFUND_LEASE_TTL_MS);

  const filter = {
    _id: orderId,
    refundStatus: { $ne: "Processed" },
    "refundReservation.state": { $ne: "unknown_outcome" },
    $or: [
      { "refundReservation.inFlight": { $ne: true } },
      { "refundReservation.leaseExpiresAt": { $lte: now } },
    ],
    ...extraFilter,
  };

  const setPatch = {
    ...extraSet,
    ...(cancelIfNotCancelled
      ? {
          orderStatus: "Cancelled",
          cancelledAt: now,
          ...(cancellationReason ? { cancellationReason } : {}),
        }
      : {}),
    "refundReservation.inFlight": true,
    "refundReservation.lockHolder": lockHolder,
    "refundReservation.leaseExpiresAt": leaseExpiresAt,
    "refundReservation.state": "reserving",
    "refundReservation.actor": actor,
    "refundReservation.startedAt": now,
    "refundReservation.lastError": null,
  };

  const claimed = await Order.findOneAndUpdate(
    filter,
    { $set: setPatch, $inc: { __v: 1 } },
    { new: true }
  );

  if (claimed) {
    return { claimed: true, order: claimed, lockHolder };
  }

  const latest = await Order.findById(orderId);
  return { claimed: false, order: latest || null, lockHolder: null };
};

const releaseRefundReservation = async (orderId, lockHolder, nextState = "idle", lastError = null) => {
  if (!orderId || !lockHolder) return null;
  return await Order.findOneAndUpdate(
    { _id: orderId, "refundReservation.lockHolder": lockHolder },
    {
      $set: {
        "refundReservation.inFlight": false,
        "refundReservation.lockHolder": null,
        "refundReservation.leaseExpiresAt": null,
        "refundReservation.state": nextState,
        "refundReservation.lastError": lastError,
      },
      $inc: { __v: 1 },
    },
    { new: true }
  );
};

// ═══════════════════════════════════════════════════════════════════════════════
// Helper: processRazorpayRefund
//
// Executes an atomic lease-protected Razorpay refund without allowing concurrent
// duplicate refunds or stale .save() overwrites. Ambiguous gateway errors transition
// refundReservation.state = "unknown_outcome" and block blind retries until reconciled.
// ═══════════════════════════════════════════════════════════════════════════════
const processRazorpayRefund = async (order, reason = "Customer cancellation", options = {}) => {
  if (!order || !order._id) {
    return { success: false, error: "Invalid order record." };
  }

  let lockHolder = options?.lockHolder || null;
  let activeOrder = order;
  let acquiredHere = false;

  if (!lockHolder) {
    const claimRes = await acquireRefundReservation({
      orderId: order._id,
      actor: options?.actor || "refund_helper",
      extraFilter: { paymentStatus: "Success" },
    });
    if (!claimRes.claimed) {
      const latest = claimRes.order;
      if (latest?.paymentStatus !== "Success") {
        return { success: false, error: "Order payment was not captured; no refund required." };
      }
      if (latest?.refundStatus === "Processed") {
        return { success: true, refundId: latest.refundId, message: "Refund has already been processed." };
      }
      if (latest?.refundReservation?.state === "unknown_outcome") {
        return {
          success: false,
          ambiguous: true,
          requiresReconciliation: true,
          code: "REFUND_OUTCOME_UNKNOWN",
          error: "Previous refund request had an ambiguous gateway outcome; manual reconciliation or webhook confirmation is required before retrying.",
        };
      }
      return {
        success: false,
        inProgress: true,
        code: "REFUND_IN_PROGRESS",
        error: "Another refund or cancellation request is currently in progress for this order.",
      };
    }
    lockHolder = claimRes.lockHolder;
    activeOrder = claimRes.order;
    acquiredHere = true;
  }

  try {
    if (activeOrder.paymentStatus !== "Success") {
      if (acquiredHere) await releaseRefundReservation(activeOrder._id, lockHolder, "idle");
      return { success: false, error: "Order payment was not captured; no refund required." };
    }
    if (activeOrder.refundStatus === "Processed") {
      if (acquiredHere) await releaseRefundReservation(activeOrder._id, lockHolder, "completed");
      return { success: true, refundId: activeOrder.refundId, message: "Refund has already been processed." };
    }
    if (activeOrder.refundReservation?.state === "unknown_outcome") {
      return {
        success: false,
        ambiguous: true,
        requiresReconciliation: true,
        code: "REFUND_OUTCOME_UNKNOWN",
        error: "Previous refund request has an unknown outcome; cannot retry blindly.",
      };
    }

    const isRealPaymentId =
      typeof activeOrder.razorpay_payment_id === "string" &&
      activeOrder.razorpay_payment_id.startsWith("pay_");
    const isGatewayReady = Boolean(razorpayInstance && RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET);

    const commitRefundFailure = async ({ ambiguous, errorMsg }) => {
      const nextReservationState = ambiguous ? "unknown_outcome" : "rejected_by_gateway";
      const casRes = await updateOrderRefundWithCas(activeOrder._id, (current) => {
        if (current.refundReservation?.lockHolder && current.refundReservation.lockHolder !== lockHolder) {
          return { abort: true, reason: "Lost refund reservation lease" };
        }
        const alreadyProcessed =
          current.refundStatus === "Processed" ||
          (Array.isArray(current.refunds) && current.refunds.some((r) => r.status === "Processed"));
        return {
          $set: {
            ...(alreadyProcessed
              ? {}
              : {
                  refundStatus: ambiguous ? "Initiated" : "Failed",
                  refundError: errorMsg,
                }),
            ...(ambiguous ? { requiresReconciliation: true } : {}),
            "refundReservation.inFlight": false,
            "refundReservation.lockHolder": null,
            "refundReservation.leaseExpiresAt": null,
            "refundReservation.state": alreadyProcessed ? "completed" : nextReservationState,
            "refundReservation.lastError": errorMsg,
          },
        };
      });
      if (casRes.order) Object.assign(order, casRes.order.toSafeObject());
      return {
        success: false,
        error: errorMsg,
        ...(ambiguous ? { ambiguous: true, requiresReconciliation: true, status: "Initiated" } : {}),
      };
    };

    if (IS_PRODUCTION) {
      // ── SECURITY: Block demo refund simulation in production ──────────────
      if (!isGatewayReady) {
        const errorMsg = "Payment gateway is not configured in production. Cannot process refund.";
        console.error(`[REFUND] ⛔ ${errorMsg} (Order: ${activeOrder.orderId})`);
        return await commitRefundFailure({ ambiguous: false, errorMsg });
      }
      if (!isRealPaymentId) {
        const errorMsg = `Order ${activeOrder.orderId} lacks a valid Razorpay transaction ID (found: ${activeOrder.razorpay_payment_id || "none"}). Simulated refund is blocked in production.`;
        console.error(`[REFUND] ⛔ ${errorMsg}`);
        return await commitRefundFailure({ ambiguous: false, errorMsg });
      }
    } else if (!isGatewayReady || !isRealPaymentId) {
      const demoRefundId = `demo_rfnd_${Date.now()}`;
      const casRes = await updateOrderRefundWithCas(activeOrder._id, (current) => {
        const nextRefunds = Array.isArray(current.refunds)
          ? current.refunds.map((r) => ({ ...(typeof r.toObject === "function" ? r.toObject() : r) }))
          : [];
        if (!nextRefunds.some((r) => r.refundId === demoRefundId)) {
          nextRefunds.push({
            refundId: demoRefundId,
            amount: current.totalAmount,
            status: "Processed",
            reason: reason || "Customer cancellation",
            createdAt: new Date(),
            processedAt: new Date(),
          });
        }
        return {
          $set: {
            refundId: demoRefundId,
            refundStatus: "Processed",
            refundAmount: current.totalAmount,
            refundError: null,
            refunds: nextRefunds,
            "refundReservation.inFlight": false,
            "refundReservation.lockHolder": null,
            "refundReservation.leaseExpiresAt": null,
            "refundReservation.state": "completed",
            "refundReservation.lastError": null,
          },
        };
      });
      if (casRes.order) Object.assign(order, casRes.order.toSafeObject());
      console.log(`[REFUND] 🧪 Demo mode simulated refund ${demoRefundId} for order ${activeOrder.orderId}`);
      return { success: true, refundId: demoRefundId, mode: "demo", status: "Processed" };
    }

    // Real Razorpay Refund API (single external invocation under lease)
    try {
      const refundPayload = {
        amount: activeOrder.totalAmount, // Razorpay amount in paise, matching order.totalAmount
        notes: {
          orderId: activeOrder.orderId,
          reason: reason || "Customer cancellation",
        },
        receipt: `rfnd_${activeOrder.orderId}`.substring(0, 40),
      };

      console.log(
        `[REFUND] 🔄 Initiating Razorpay refund for order ${activeOrder.orderId} (payment ${activeOrder.razorpay_payment_id}, amount: ${activeOrder.totalAmount} paise)...`
      );
      const refund = await razorpayInstance.payments.refund(activeOrder.razorpay_payment_id, refundPayload);

      const rfndStatus = refund.status === "processed" ? "Processed" : "Initiated";
      const rfndAmount = Number.isInteger(Number(refund.amount)) && Number(refund.amount) > 0
        ? Number(refund.amount)
        : activeOrder.totalAmount;

      const casRes = await updateOrderRefundWithCas(activeOrder._id, (current) => {
        const nextRefunds = Array.isArray(current.refunds)
          ? current.refunds.map((r) => ({ ...(typeof r.toObject === "function" ? r.toObject() : r) }))
          : [];
        const existingIdx = nextRefunds.findIndex((r) => r.refundId === refund.id);
        if (existingIdx >= 0) {
          // If webhook already finalized Processed, never downgrade it to Initiated
          if (nextRefunds[existingIdx].status !== "Processed") {
            nextRefunds[existingIdx].status = rfndStatus;
            nextRefunds[existingIdx].amount = rfndAmount;
            if (rfndStatus === "Processed") nextRefunds[existingIdx].processedAt = new Date();
          }
        } else {
          nextRefunds.push({
            refundId: refund.id,
            amount: rfndAmount,
            status: rfndStatus,
            reason: reason || "Customer cancellation",
            createdAt: new Date(),
            processedAt: rfndStatus === "Processed" ? new Date() : null,
          });
        }

        const hasAnyProcessed =
          current.refundStatus === "Processed" || nextRefunds.some((r) => r.status === "Processed");
        const cumulativeProcessed = nextRefunds
          .filter((r) => r.status === "Processed")
          .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

        return {
          $set: {
            refundId: refund.id,
            refundStatus: hasAnyProcessed ? "Processed" : rfndStatus,
            refundAmount: hasAnyProcessed ? cumulativeProcessed : rfndAmount,
            refundError: null,
            refunds: nextRefunds,
            "refundReservation.inFlight": false,
            "refundReservation.lockHolder": null,
            "refundReservation.leaseExpiresAt": null,
            "refundReservation.state": hasAnyProcessed ? "completed" : "idle",
            "refundReservation.lastError": null,
          },
        };
      });

      const updatedOrder = casRes.order || activeOrder;
      Object.assign(order, updatedOrder.toSafeObject());
      console.log(`[REFUND] ✅ Razorpay refund ${refund.id} status: ${order.refundStatus} for order ${activeOrder.orderId}`);
      return { success: true, refundId: refund.id, status: order.refundStatus, order: updatedOrder };
    } catch (error) {
      const errorMsg = error?.error?.description || error?.message || "Razorpay refund request failed";
      const ambiguous = isAmbiguousRefundGatewayError(error);
      console.error(
        `[REFUND] ❌ Razorpay refund ${ambiguous ? "AMBIGUOUS failure" : "rejected"} for order ${activeOrder.orderId}:`,
        errorMsg
      );
      return await commitRefundFailure({ ambiguous, errorMsg });
    }
  } finally {
    // Only safety-release if acquired here and still held due to unexpected exception
    if (acquiredHere && lockHolder) {
      try {
        await Order.updateOne(
          { _id: activeOrder._id, "refundReservation.lockHolder": lockHolder },
          {
            $set: {
              "refundReservation.inFlight": false,
              "refundReservation.lockHolder": null,
              "refundReservation.leaseExpiresAt": null,
            },
          }
        );
      } catch (_releaseErr) {}
    }
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/orders/:id/cancel
//
// Allows an authenticated user to cancel their own order before shipment.
// Uses atomic CAS + refund lease reservation before calling Razorpay or restoring
// stock so concurrent customer cancel & admin refund never double-refund.
// ═══════════════════════════════════════════════════════════════════════════════
const cancelMyOrder = async (req, res) => {
  let lockHolder = null;
  let claimedOrderId = null;

  try {
    if (!isRegisteredActor(req)) {
      return res.status(403).json({
        success: false,
        error: "Please sign in with a registered account to cancel an order.",
        code: "AUTH_GUEST_RESTRICTED",
      });
    }

    const { id } = req.params;
    const { reason } = req.body;

    const order = mongoose.Types.ObjectId.isValid(id)
      ? await Order.findById(id)
      : await Order.findOne({ orderId: id });

    if (!order) {
      return res.status(404).json({ success: false, error: "Order not found." });
    }

    // Verify ownership
    if (order.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, error: "Not authorized to cancel this order." });
    }

    // Fast-path pre-checks for clear UX errors
    if (["Shipped", "Out for Delivery"].includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        error: "Order has already been dispatched. Please contact customer support for returns.",
      });
    }

    if (order.orderStatus === "Delivered") {
      return res.status(400).json({
        success: false,
        error: "Delivered orders cannot be cancelled. You can request a return via support.",
      });
    }

    if (order.orderStatus === "Cancelled") {
      return res.status(400).json({
        success: false,
        error: "Order is already cancelled.",
      });
    }

    const cancellationReason = reason || "Cancelled by customer";

    // Atomic cancellation + refund reservation BEFORE calling Razorpay or touching inventory
    const claimRes = await acquireRefundReservation({
      orderId: order._id,
      actor: `customer:${req.user._id}`,
      extraFilter: {
        orderStatus: { $nin: ["Shipped", "Out for Delivery", "Delivered", "Cancelled"] },
      },
      cancelIfNotCancelled: true,
      cancellationReason,
    });

    if (!claimRes.claimed) {
      const current = claimRes.order;
      if (current?.orderStatus === "Cancelled") {
        return res.status(400).json({ success: false, error: "Order is already cancelled." });
      }
      if (current && ["Shipped", "Out for Delivery", "Delivered"].includes(current.orderStatus)) {
        return res.status(400).json({
          success: false,
          error: `Cannot cancel order in "${current.orderStatus}" status.`,
        });
      }
      if (current?.refundReservation?.state === "unknown_outcome") {
        return res.status(409).json({
          success: false,
          code: "REFUND_OUTCOME_UNKNOWN",
          error: "A refund attempt on this order has an unconfirmed outcome; support reconciliation is in progress.",
        });
      }
      return res.status(409).json({
        success: false,
        code: "REFUND_IN_PROGRESS",
        error: "Order cancellation or refund is already in progress.",
      });
    }

    const claimedOrder = claimRes.order;
    lockHolder = claimRes.lockHolder;
    claimedOrderId = claimedOrder._id;

    // Work from fresh DB snapshot so order never reflects stale pre-claim values
    Object.assign(order, claimedOrder.toSafeObject());

    // Execute external refund strictly if DB shows captured payment; otherwise release reservation
    let refundResult = null;
    if (claimedOrder.paymentStatus === "Success") {
      refundResult = await processRazorpayRefund(order, cancellationReason, {
        lockHolder,
        actor: `customer:${req.user._id}`,
      });
    } else {
      await releaseRefundReservation(claimedOrder._id, lockHolder, "idle");
    }
    lockHolder = null;

    // Atomically restore inventory inside MongoDB transaction (strictly requires Cancelled in DB)
    const restoreRes = await restoreOrderInventoryAtomic(order._id);
    if (restoreRes?.order) {
      Object.assign(order, restoreRes.order.toSafeObject());
    } else {
      const fresh = await Order.findById(order._id);
      if (fresh) Object.assign(order, fresh.toSafeObject());
    }

    // Send customer cancellation & refund notification email AFTER state & restore commit
    await sendOrderCancellationEmail(order);

    console.log(`[ORDERS] 🚫 Order ${order.orderId} cancelled by customer ${req.user.email || req.user.phone || req.user._id} (Refund: ${order.refundStatus})`);

    return res.status(200).json({
      success: true,
      message: "Order successfully cancelled.",
      order: typeof order.toSafeObject === "function" ? order.toSafeObject() : order,
      refund: refundResult,
    });
  } catch (error) {
    if (claimedOrderId && lockHolder) {
      await releaseRefundReservation(claimedOrderId, lockHolder, "rejected_by_gateway", error.message).catch(() => {});
    }
    console.error("[ORDERS] ❌ Error cancelling order:", error.message);
    return res.status(500).json({
      success: false,
      error: "Failed to cancel order. Please try again.",
    });
  }
};

module.exports = {
  createOrder,
  verifyPayment,
  getMyOrders,
  cancelMyOrder,
  processRazorpayRefund,
  acquireRefundReservation,
  releaseRefundReservation,
  updateOrderRefundWithCas,
  processPaymentSideEffects,
  executeTransactionalInventoryDecrement,
  restoreOrderInventoryAtomic,
  runWithMongoTransaction,
  buildInvoiceFields,
  sendAdminOrderNotification,
  sendOrderShippingEmail,
  sendOrderDeliveredEmail,
  sendOrderCancellationEmail,
};
