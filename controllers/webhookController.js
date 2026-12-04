// ─────────────────────────────────────────────────────────────────────────────
// controllers/webhookController.js
//
// AMBIENCE — Razorpay Webhook Handler (Enterprise-Hardened)
//
// SECURITY & INTEGRITY GUARANTEES:
//   • HMAC-SHA256 signature verification on raw Buffer body (timingSafeEqual)
//   • Strict validation of secret, signature header hex format, Buffer body,
//     JSON payload object, and live MongoDB readiness (503 retryable outage guard)
//   • Layer 1 durable WebhookEvent deduplication via unique x-razorpay-event-id
//     index (returns 200 without side effects ONLY once confirmed terminal)
//   • Layer 2 business idempotency & unit-verified amount/INR currency checks
//     for both Orders (totalAmount in paise) and Subscriptions (priceINR * 100)
//   • Never treats payment.authorized as captured; recovers non-cancelled Failed
//     orders on valid capture; quarantines post-cancel & conflicting payment IDs
//   • Refund lifecycle separates refund.created (Initiated) from refund.processed
//     (cumulative refunds[]) and never blindly restocks uncancelled orders
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require("crypto");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const Subscription = require("../models/Subscription");
const WebhookEvent = require("../models/WebhookEvent");
const {
  processPaymentSideEffects,
  restoreOrderInventoryAtomic,
  updateOrderRefundWithCas,
  sendOrderCancellationEmail,
  buildInvoiceFields,
} = require("./paymentController");
const { activateSubscriptionFromPayment } = require("./subscriptionController");

const EVENT_LEASE_TTL_MS = 60 * 1000;

const sanitizeEnv = (val) => {
  if (!val || typeof val !== "string") return "";
  let clean = val.trim();
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  return clean;
};

const extractEntityMetadata = (event, payloadData) => {
  const payment = payloadData?.payment?.entity;
  const orderEntity = payloadData?.order?.entity;
  const refund = payloadData?.refund?.entity;

  if (refund) {
    return {
      entityType: "refund",
      entityId: refund.id || refund.payment_id || null,
      razorpayOrderId: refund.notes?.razorpayOrderId || null,
    };
  }
  if (payment) {
    return {
      entityType: "payment",
      entityId: payment.id || null,
      razorpayOrderId: payment.order_id || orderEntity?.id || null,
    };
  }
  if (orderEntity) {
    return {
      entityType: "order",
      entityId: orderEntity.id || null,
      razorpayOrderId: orderEntity.id || null,
    };
  }
  return { entityType: "unknown", entityId: null, razorpayOrderId: null };
};

const claimWebhookEventLease = async ({ eventId, event, entityMeta, payloadHash }) => {
  const now = new Date();
  const lockHolder = `wh_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const lockExpiresAt = new Date(now.getTime() + EVENT_LEASE_TTL_MS);

  try {
    await WebhookEvent.create({
      eventId,
      event,
      entityType: entityMeta.entityType,
      entityId: entityMeta.entityId,
      razorpayOrderId: entityMeta.razorpayOrderId,
      status: "processing",
      lockHolder,
      lockExpiresAt,
      attempts: 1,
      payloadHash,
    });
    return { action: "claimed", lockHolder };
  } catch (createErr) {
    if (createErr?.code !== 11000) {
      throw createErr;
    }

    const existing = await WebhookEvent.findOne({ eventId });
    if (existing && ["processed", "ignored", "quarantined"].includes(existing.status)) {
      return { action: "duplicate_terminal", existingStatus: existing.status };
    }

    const reclaimed = await WebhookEvent.findOneAndUpdate(
      {
        eventId,
        $or: [
          { status: "retryable" },
          { status: "processing", lockExpiresAt: { $lte: now } },
        ],
      },
      {
        $set: {
          status: "processing",
          lockHolder,
          lockExpiresAt,
          lastError: null,
        },
        $inc: { attempts: 1 },
      },
      { new: true }
    );

    if (reclaimed) {
      return { action: "reclaimed", lockHolder };
    }

    // Active worker still holds an unexpired processing lease
    return { action: "in_flight" };
  }
};

const finalizeWebhookEvent = async ({ eventId, lockHolder, status, reason = null, error = null }) => {
  await WebhookEvent.updateOne(
    { eventId, lockHolder },
    {
      $set: {
        status,
        lockHolder: null,
        lockExpiresAt: null,
        ...(reason ? { quarantineReason: reason } : {}),
        ...(error ? { lastError: error } : {}),
        ...(status !== "retryable" ? { processedAt: new Date() } : {}),
      },
    }
  );
};

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/payment/webhook
//
// Razorpay sends webhook events to this endpoint.
// The request body is raw (Buffer) via express.raw in server.js.
// ═══════════════════════════════════════════════════════════════════════════════
const handleWebhook = async (req, res) => {
  const WEBHOOK_SECRET = sanitizeEnv(process.env.RAZORPAY_WEBHOOK_SECRET);

  // ── Guard: Webhook secret must be configured ────────────────────────────
  if (!WEBHOOK_SECRET) {
    console.error("[WEBHOOK] CRITICAL: RAZORPAY_WEBHOOK_SECRET is not configured");
    return res.status(500).json({ status: "error", message: "Webhook not configured" });
  }

  // ── Step 1: Verify HMAC-SHA256 Signature Header & Raw Buffer Body ───────
  const rawSigHeader = req.headers["x-razorpay-signature"];
  if (typeof rawSigHeader !== "string" || !/^[0-9a-f]{64}$/i.test(rawSigHeader.trim())) {
    console.warn(`[WEBHOOK] ⛔ Missing or malformed X-Razorpay-Signature header — IP: ${req.ip}`);
    return res.status(400).json({ status: "error", message: "Invalid or missing signature" });
  }
  const receivedSignature = rawSigHeader.trim();

  // req.body MUST be a raw Buffer (set up via express.raw in server.js)
  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    console.warn(`[WEBHOOK] ⛔ Empty or non-raw request body — IP: ${req.ip}`);
    return res.status(400).json({ status: "error", message: "Invalid raw request body" });
  }

  const expectedSignature = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");

  let isValid = false;
  try {
    isValid = crypto.timingSafeEqual(
      Buffer.from(expectedSignature, "hex"),
      Buffer.from(receivedSignature, "hex")
    );
  } catch (err) {
    console.warn(`[WEBHOOK] ⛔ Signature verification buffer error — IP: ${req.ip}`);
    return res.status(400).json({ status: "error", message: "Invalid signature" });
  }

  if (!isValid) {
    console.warn(
      `[WEBHOOK] ⛔ Signature verification FAILED — IP: ${req.ip} | ` +
      `Received: ${receivedSignature.substring(0, 16)}...`
    );
    return res.status(400).json({ status: "error", message: "Signature verification failed" });
  }

  // ── Step 2: Parse Verified JSON Payload Object ──────────────────────────
  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch (parseErr) {
    console.error(`[WEBHOOK] ❌ Failed to parse webhook payload: ${parseErr.message}`);
    return res.status(400).json({ status: "error", message: "Invalid JSON" });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return res.status(400).json({ status: "error", message: "Webhook payload must be a JSON object" });
  }

  const event = typeof payload.event === "string" ? payload.event.trim() : "";
  if (!event) {
    return res.status(400).json({ status: "error", message: "Missing webhook event type" });
  }
  const payloadData = payload.payload && typeof payload.payload === "object" ? payload.payload : {};

  // ── Step 3: Guard MongoDB Connectivity (return retryable 503 if offline) ─
  if (mongoose.connection.readyState !== 1) {
    console.error(`[WEBHOOK] ⚠️ MongoDB disconnected (state=${mongoose.connection.readyState}) for ${event} — returning 503 for retry`);
    return res.status(503).json({ status: "retry", message: "Database temporarily unavailable" });
  }

  const payloadHash = crypto
    .createHash("sha256")
    .update(rawBody)
    .digest("hex")
    .substring(0, 16);

  const entityMeta = extractEntityMetadata(event, payloadData);
  const rawEventHeader = req.headers["x-razorpay-event-id"];
  const eventId =
    typeof rawEventHeader === "string" && rawEventHeader.trim()
      ? rawEventHeader.trim()
      : `fallback:${event}:${entityMeta.entityId || "none"}:${payloadHash}`;

  console.log(
    `[WEBHOOK] 📩 Received event: ${event} | EventID: ${eventId} | ` +
    `Entity: ${entityMeta.entityId || "N/A"} | Order: ${entityMeta.razorpayOrderId || "N/A"}`
  );

  // ── Step 4: Layer 1 Durable Event-ID Deduplication ──────────────────────
  let leaseClaim;
  try {
    leaseClaim = await claimWebhookEventLease({ eventId, event, entityMeta, payloadHash });
  } catch (claimErr) {
    console.error(`[WEBHOOK] ❌ Failed to acquire WebhookEvent lease for ${eventId}: ${claimErr.message}`);
    return res.status(503).json({ status: "retry", message: "Event ledger unavailable" });
  }

  if (leaseClaim.action === "duplicate_terminal") {
    console.log(`[WEBHOOK] ℹ️ Duplicate event acknowledged without reprocessing: ${eventId} (status=${leaseClaim.existingStatus})`);
    return res.status(200).json({ status: "ok", duplicate: true });
  }

  if (leaseClaim.action === "in_flight") {
    console.warn(`[WEBHOOK] ⏳ Concurrent delivery for in-flight event ${eventId} — returning 503`);
    return res.status(503).json({ status: "retry", message: "Event currently processing" });
  }

  const lockHolder = leaseClaim.lockHolder;

  // ── Step 5: Route Verified & Deduplicated Event ─────────────────────────
  try {
    let outcome;
    switch (event) {
      case "payment.captured":
      case "order.paid":
        outcome = await handlePaymentSuccess(event, payloadData, eventId, payloadHash);
        break;

      case "payment.authorized":
        outcome = {
          status: "ignored",
          reason: "payment.authorized acknowledged without capturing or confirming order",
        };
        break;

      case "payment.failed":
        outcome = await handlePaymentFailure(event, payloadData, eventId, payloadHash);
        break;

      case "refund.created":
        outcome = await handleRefundCreated(event, payloadData, eventId, payloadHash);
        break;

      case "refund.processed":
        outcome = await handleRefundProcessed(event, payloadData, eventId, payloadHash);
        break;

      case "refund.failed":
        outcome = await handleRefundFailed(event, payloadData, eventId, payloadHash);
        break;

      default:
        console.log(`[WEBHOOK] ℹ️ Unhandled event type: ${event} — acknowledged`);
        outcome = { status: "ignored", reason: `Unhandled event type: ${event}` };
    }

    await finalizeWebhookEvent({
      eventId,
      lockHolder,
      status: outcome?.status || "processed",
      reason: outcome?.reason || null,
    });

    return res.status(200).json({ status: "ok", outcome: outcome?.status || "processed" });
  } catch (err) {
    console.error(`[WEBHOOK] ❌ Retryable processing error for ${event} (${eventId}): ${err.message}`);
    try {
      await finalizeWebhookEvent({
        eventId,
        lockHolder,
        status: "retryable",
        error: err.message,
      });
    } catch (_markErr) {}
    return res.status(503).json({ status: "retry", message: "Temporary processing error" });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// Handler: payment.captured / order.paid
//
// • Never treats payment.authorized / non-captured payments as settled.
// • Validates exact paise amount (Order.totalAmount / Subscription.priceINR * 100)
//   and INR currency against authoritative DB records.
// • Recovers eligible non-cancelled Failed orders on retry capture.
// • Quarantines late capture on Cancelled orders & conflicting payment IDs.
// • Activates ordinary Razorpay Order Subscriptions when no Order matches.
// ═══════════════════════════════════════════════════════════════════════════════
const handlePaymentSuccess = async (event, payloadData, eventId, payloadHash) => {
  const payment = payloadData?.payment?.entity;
  const orderEntity = payloadData?.order?.entity;

  if (!payment || typeof payment !== "object") {
    console.warn(`[WEBHOOK] ⚠️ ${event} — missing payment entity in payload`);
    return { status: "ignored", reason: "Missing payment entity" };
  }

  const razorpayOrderId = payment.order_id || orderEntity?.id;
  const razorpayPaymentId = payment.id;
  const amountPaise = Number(payment.amount);
  const currency = typeof payment.currency === "string" ? payment.currency.trim().toUpperCase() : "";

  if (!razorpayOrderId || !razorpayPaymentId) {
    console.warn(`[WEBHOOK] ⚠️ ${event} — missing order_id or payment.id`);
    return { status: "ignored", reason: "Missing order_id or payment.id" };
  }

  // Reject authorized/uncaptured states explicitly
  const isPaymentCaptured = payment.status === "captured" || payment.captured === true;
  if (!isPaymentCaptured) {
    console.warn(
      `[WEBHOOK] ⚠️ Ignoring non-captured ${event} for ${razorpayOrderId} (payment.status=${payment.status})`
    );
    return { status: "ignored", reason: `Payment status "${payment.status}" is not captured` };
  }

  // Event-specific validation for order.paid
  if (event === "order.paid") {
    if (!orderEntity || typeof orderEntity !== "object") {
      return { status: "quarantined", reason: "order.paid missing order.entity" };
    }
    if (
      orderEntity.id !== razorpayOrderId ||
      orderEntity.status !== "paid" ||
      Number(orderEntity.amount_due) !== 0 ||
      !Number.isInteger(Number(orderEntity.amount_paid)) ||
      Number(orderEntity.amount_paid) !== amountPaise
    ) {
      console.warn(
        `[WEBHOOK] ⛔ Invalid order.paid entity state for ${razorpayOrderId}: ` +
        `status=${orderEntity.status}, amount_paid=${orderEntity.amount_paid}, amount_due=${orderEntity.amount_due}, payment.amount=${amountPaise}`
      );
      return { status: "quarantined", reason: "order.paid entity mismatch or unpaid balance" };
    }
  }

  // Block demo order IDs in production unless explicitly opted in
  const isProduction = process.env.NODE_ENV === "production";
  const allowDemo = process.env.ALLOW_DEMO_PAYMENTS === "true";
  if (isProduction && !allowDemo && String(razorpayOrderId).startsWith("demo_")) {
    console.error(`[WEBHOOK] ⛔ Demo order webhook BLOCKED in production: ${razorpayOrderId}`);
    return { status: "quarantined", reason: "Demo order blocked in production" };
  }

  const existingOrder = await Order.findOne({ razorpay_order_id: razorpayOrderId });

  // Subtask: Subscription ordinary Razorpay Order activation when no Order matches
  if (!existingOrder) {
    const existingSub = await Subscription.findOne({ razorpayOrderId });
    if (existingSub) {
      const subRes = await activateSubscriptionFromPayment({
        subscription: existingSub,
        razorpayPaymentId,
        amountPaise,
        currency,
        notesUserId: payment.notes?.userId,
        eventId,
        viaWebhook: true,
      });
      if (!subRes.ok) {
        console.warn(
          `[WEBHOOK] ⚠️ Subscription ${event} flagged (${subRes.code}) for ${razorpayOrderId}: ${subRes.reason}`
        );
        return { status: subRes.status || "quarantined", reason: subRes.reason };
      }
      console.log(
        `[WEBHOOK] ✅ Subscription verified via webhook: ${existingSub._id} | ` +
        `Plan: ${existingSub.plan} | Payment: ${razorpayPaymentId} | ActivatedNow: ${Boolean(subRes.activatedNow)}`
      );
      return { status: "processed" };
    }

    console.warn(`[WEBHOOK] ⚠️ Order/Subscription NOT FOUND for razorpay_order_id: ${razorpayOrderId}`);
    return { status: "ignored", reason: "Order not found" };
  }

  // Validate exact paise amount & currency against authoritative Order.totalAmount
  const expectedPaise = existingOrder.totalAmount;
  const expectedCurrency = String(existingOrder.currency || "INR").trim().toUpperCase();
  if (
    !Number.isInteger(amountPaise) ||
    amountPaise <= 0 ||
    amountPaise !== expectedPaise ||
    currency !== expectedCurrency ||
    (event === "order.paid" && Number(orderEntity.amount_paid) !== expectedPaise)
  ) {
    console.error(
      `[WEBHOOK] ⛔ Amount/Currency MISMATCH for Order ${existingOrder.orderId}: ` +
      `received=${amountPaise} ${currency}, expected=${expectedPaise} ${expectedCurrency}`
    );
    await Order.updateOne(
      { _id: existingOrder._id },
      {
        $set: { requiresReconciliation: true },
        $push: {
          paymentConflicts: {
            paymentId: razorpayPaymentId,
            amount: Number.isFinite(amountPaise) ? amountPaise : null,
            currency: currency || null,
            event,
            eventId,
            reason: `Amount/currency mismatch: got ${amountPaise} ${currency}, expected ${expectedPaise} ${expectedCurrency}`,
          },
          webhookEvents: {
            $each: [{ event: `${event}:mismatch`, timestamp: new Date(), payloadHash }],
            $slice: -50,
          },
        },
      }
    );
    return { status: "quarantined", reason: "Amount or currency mismatch" };
  }

  // Cancelled Order Guard: NEVER resurrect Cancelled orders or decrement stock!
  if (existingOrder.orderStatus === "Cancelled") {
    console.error(
      `[WEBHOOK] 🚨 Late capture received for CANCELLED order ${existingOrder.orderId} ` +
      `(Payment: ${razorpayPaymentId}) — quarantining for refund review without restocking decrement`
    );
    await Order.updateOne(
      { _id: existingOrder._id },
      {
        $set: {
          requiresRefundReview: true,
          requiresReconciliation: true,
        },
        $push: {
          paymentConflicts: {
            paymentId: razorpayPaymentId,
            amount: amountPaise,
            currency,
            event,
            eventId,
            reason: "Late payment captured after order was already Cancelled",
          },
          webhookEvents: {
            $each: [{ event: `${event}:post_cancel`, timestamp: new Date(), payloadHash }],
            $slice: -50,
          },
        },
      }
    );
    return { status: "quarantined", reason: "Captured payment after order cancellation" };
  }

  // Conflicting Payment ID Guard on already-Success order
  if (
    existingOrder.paymentStatus === "Success" &&
    existingOrder.razorpay_payment_id &&
    existingOrder.razorpay_payment_id !== razorpayPaymentId
  ) {
    console.error(
      `[WEBHOOK] 🚨 Conflicting payment ID on paid order ${existingOrder.orderId}: ` +
      `incoming=${razorpayPaymentId}, original=${existingOrder.razorpay_payment_id}`
    );
    await Order.updateOne(
      { _id: existingOrder._id },
      {
        $set: { requiresReconciliation: true },
        $push: {
          paymentConflicts: {
            paymentId: razorpayPaymentId,
            amount: amountPaise,
            currency,
            event,
            eventId,
            reason: `Conflicting captured payment_id (original: ${existingOrder.razorpay_payment_id})`,
          },
          webhookEvents: {
            $each: [{ event: `${event}:conflict`, timestamp: new Date(), payloadHash }],
            $slice: -50,
          },
        },
      }
    );
    return { status: "quarantined", reason: "Conflicting payment_id on settled order" };
  }

  const invoicePatch = existingOrder.invoiceNumber ? {} : buildInvoiceFields();

  // Single atomic CAS transition: settles eligible non-cancelled orders from Pending OR Failed.
  // Prevents lost captures if payment.failed races ahead of payment.captured / order.paid.
  const updatedOrder = await Order.findOneAndUpdate(
    {
      razorpay_order_id: razorpayOrderId,
      paymentStatus: { $in: ["Pending", "Failed"] },
      orderStatus: { $ne: "Cancelled" },
    },
    {
      $set: {
        razorpay_payment_id: razorpayPaymentId,
        paymentStatus: "Success",
        orderStatus: "Confirmed",
        webhookVerified: true,
        paidAt: new Date(),
        ...invoicePatch,
      },
      $push: {
        webhookEvents: {
          $each: [{ event, timestamp: new Date(), payloadHash }],
          $slice: -50,
        },
      },
    },
    { new: true }
  );

  if (updatedOrder) {
    if (existingOrder.paymentStatus === "Failed") {
      console.log(
        `[WEBHOOK] 🔄 Recovered non-cancelled Failed order ${updatedOrder.orderId} via verified ${event}`
      );
    }
    console.log(
      `[WEBHOOK] ✅ Order PAID via webhook: ${updatedOrder.orderId} | ` +
      `Payment: ${razorpayPaymentId} | Amount: ₹${amountPaise / 100}`
    );

    // Transactional inventory decrement + post-commit notification outbox
    await processPaymentSideEffects(updatedOrder);
    return { status: "processed" };
  }

  // Re-fetch to inspect concurrent or duplicate transition
  const latestOrder = await Order.findOne({ razorpay_order_id: razorpayOrderId });
  if (!latestOrder) {
    return { status: "ignored", reason: "Order disappeared" };
  }

  if (latestOrder.orderStatus === "Cancelled") {
    await Order.updateOne(
      { _id: latestOrder._id },
      {
        $set: { requiresRefundReview: true, requiresReconciliation: true },
        $push: {
          paymentConflicts: {
            paymentId: razorpayPaymentId,
            amount: amountPaise,
            currency,
            event,
            eventId,
            reason: "Concurrent capture after order cancellation",
          },
        },
      }
    );
    return { status: "quarantined", reason: "Concurrent cancel race flagged for refund review" };
  }

  if (latestOrder.paymentStatus === "Success") {
    if (latestOrder.razorpay_payment_id && latestOrder.razorpay_payment_id !== razorpayPaymentId) {
      await Order.updateOne(
        { _id: latestOrder._id },
        {
          $set: { requiresReconciliation: true },
          $push: {
            paymentConflicts: {
              paymentId: razorpayPaymentId,
              amount: amountPaise,
              currency,
              event,
              eventId,
              reason: `Concurrent conflicting payment_id (original: ${latestOrder.razorpay_payment_id})`,
            },
          },
        }
      );
      return { status: "quarantined", reason: "Concurrent payment_id conflict" };
    }

    console.log(
      `[WEBHOOK] ℹ️ Duplicate ${event} for already-paid order: ${latestOrder.orderId} | ` +
      `Payment: ${razorpayPaymentId} — verifying side-effects`
    );

    // CRASH RECOVERY: Recover incomplete transactional inventory or retryable/pending notifications
    if (
      !latestOrder.inventoryDecremented ||
      !latestOrder.confirmationEmailSent ||
      !latestOrder.adminNotificationEmailSent
    ) {
      console.log(`[WEBHOOK] 🔄 Recovering pending side-effects via webhook for order: ${latestOrder.orderId}`);
      await processPaymentSideEffects(latestOrder);
    }

    await Order.updateOne(
      { _id: latestOrder._id },
      {
        $set: { webhookVerified: true },
        $push: {
          webhookEvents: {
            $each: [{ event: `${event}:duplicate`, timestamp: new Date(), payloadHash }],
            $slice: -50,
          },
        },
      }
    );
    return { status: "processed" };
  }

  console.warn(
    `[WEBHOOK] ⚠️ Order ${latestOrder.orderId} in unexpected state: ${latestOrder.paymentStatus} | Event: ${event}`
  );
  return { status: "ignored", reason: `Unexpected paymentStatus: ${latestOrder.paymentStatus}` };
};

// ═══════════════════════════════════════════════════════════════════════════════
// Handler: payment.failed
//
// Marks a Pending order as "Failed" without disturbing Success orders.
// Also records failure info cleanly on pending Subscription orders.
// ═══════════════════════════════════════════════════════════════════════════════
const handlePaymentFailure = async (event, payloadData, eventId, payloadHash) => {
  const payment = payloadData?.payment?.entity;
  if (!payment || typeof payment !== "object") {
    return { status: "ignored", reason: "Missing payment entity" };
  }

  const razorpayOrderId = payment.order_id || payloadData?.order?.entity?.id;
  const razorpayPaymentId = payment.id || null;
  const errorCode = payment.error_code || "unknown";
  const errorDescription = payment.error_description || "Payment failed";

  if (!razorpayOrderId) {
    return { status: "ignored", reason: "Missing order_id" };
  }

  const updatedOrder = await Order.findOneAndUpdate(
    {
      razorpay_order_id: razorpayOrderId,
      paymentStatus: "Pending",
    },
    {
      $set: {
        razorpay_payment_id: razorpayPaymentId,
        paymentStatus: "Failed",
        lastPaymentFailure: {
          paymentId: razorpayPaymentId,
          code: errorCode,
          description: errorDescription,
          at: new Date(),
        },
      },
      $push: {
        webhookEvents: {
          $each: [{ event, timestamp: new Date(), payloadHash }],
          $slice: -50,
        },
      },
    },
    { new: true }
  );

  if (updatedOrder) {
    console.warn(
      `[WEBHOOK] ⛔ Payment FAILED via webhook: ${updatedOrder.orderId} | ` +
      `Payment: ${razorpayPaymentId} | Error: ${errorCode}`
    );
    return { status: "processed" };
  }

  // Check if this failed attempt belongs to a Subscription order
  const sub = await Subscription.findOne({ razorpayOrderId });
  if (sub) {
    if (sub.status === "pending") {
      await Subscription.updateOne(
        { _id: sub._id, status: "pending" },
        {
          $set: {
            lastPaymentFailure: {
              paymentId: razorpayPaymentId,
              code: errorCode,
              description: errorDescription,
              at: new Date(),
            },
          },
        }
      );
      return { status: "processed" };
    }
    return { status: "ignored", reason: `Subscription already in status=${sub.status}` };
  }

  return { status: "ignored", reason: `Order ${razorpayOrderId} not pending or missing` };
};

// Correlate refund strictly against settled Order via razorpay_payment_id first
const resolveOrderForRefund = async (refund) => {
  const paymentId = refund?.payment_id || null;
  const refundId = refund?.id || null;

  let order = null;
  if (paymentId) {
    order = await Order.findOne({ razorpay_payment_id: paymentId });
  } else if (refundId) {
    order = await Order.findOne({
      $or: [{ refundId }, { "refunds.refundId": refundId }],
    });
  }

  if (!order) {
    return { order: null, mismatchReason: "Order not found for refund payment_id" };
  }

  if (paymentId && order.razorpay_payment_id !== paymentId) {
    return { order: null, mismatchReason: "Refund payment_id mismatch" };
  }

  if (order.paymentStatus !== "Success") {
    return {
      order: null,
      mismatchReason: `Cannot apply refund when paymentStatus="${order.paymentStatus}"`,
    };
  }

  // Detect conflicting notes.orderId (never trust notes.orderId alone)
  const notesOrderId = refund?.notes?.orderId;
  if (notesOrderId && order.orderId && String(notesOrderId).trim() !== String(order.orderId).trim()) {
    await Order.updateOne(
      { _id: order._id },
      {
        $set: { requiresReconciliation: true },
        $push: {
          paymentConflicts: {
            paymentId: paymentId || null,
            amount: refund.amount ?? null,
            event: "refund_notes_mismatch",
            reason: `Refund notes.orderId (${notesOrderId}) disagrees with payment order (${order.orderId})`,
          },
        },
      }
    );
  }

  return { order, mismatchReason: null };
};

// ═══════════════════════════════════════════════════════════════════════════════
// Handler: refund.created
//
// Records Initiated refund under optimistic CAS (__v) without cancelling active
// orders, restoring stock, overwriting concurrent refund records, or downgrading
// any already-Processed refund.
// ═══════════════════════════════════════════════════════════════════════════════
const cloneRefundEntries = (list) =>
  Array.isArray(list)
    ? list.map((r) => ({ ...(typeof r.toObject === "function" ? r.toObject() : r) }))
    : [];

const handleRefundCreated = async (event, payloadData, eventId, payloadHash) => {
  const refund = payloadData?.refund?.entity;
  if (!refund || typeof refund !== "object" || !refund.id) {
    return { status: "ignored", reason: "Missing refund entity" };
  }

  const { order, mismatchReason } = await resolveOrderForRefund(refund);
  if (!order) {
    console.warn(`[WEBHOOK] ⚠️ ${event} skipped: ${mismatchReason}`);
    return { status: "ignored", reason: mismatchReason };
  }

  const amountPaise = Math.max(0, Number(refund.amount) || 0);
  const casRes = await updateOrderRefundWithCas(order._id, (current) => {
    const nextRefunds = cloneRefundEntries(current.refunds);
    const existingIdx = nextRefunds.findIndex((r) => r.refundId === refund.id);

    if (existingIdx < 0) {
      nextRefunds.push({
        refundId: refund.id,
        amount: amountPaise,
        status: "Initiated",
        reason: refund.notes?.reason || "Gateway refund initiated",
        createdAt: new Date(),
      });
    }

    const hasAnyProcessed =
      current.refundStatus === "Processed" || nextRefunds.some((r) => r.status === "Processed");

    const setPatch = {
      refunds: nextRefunds,
      ...(hasAnyProcessed ? {} : { refundStatus: "Initiated", refundId: refund.id }),
    };

    return {
      ...(hasAnyProcessed ? {} : { extraFilter: { refundStatus: { $ne: "Processed" } } }),
      $set: setPatch,
      $push: {
        webhookEvents: {
          $each: [{ event, timestamp: new Date(), payloadHash }],
          $slice: -50,
        },
      },
    };
  });

  if (!casRes.updated && casRes.reason) {
    return { status: "ignored", reason: casRes.reason };
  }
  return { status: "processed" };
};

// ═══════════════════════════════════════════════════════════════════════════════
// Handler: refund.processed
//
// • Uses optimistic __v CAS so concurrent partial refunds NEVER overwrite each other.
// • Deduplicates refund IDs & accumulates refundAmount from persisted records.
// • Preserves active orderStatus for partial/non-cancelled refunds.
// • NEVER auto-restocks uncancelled orders; restores stock atomically ONLY when
//   orderStatus === "Cancelled" and cumulative refund reaches totalAmount.
// ═══════════════════════════════════════════════════════════════════════════════
const handleRefundProcessed = async (event, payloadData, eventId, payloadHash) => {
  const refund = payloadData?.refund?.entity;
  if (!refund || typeof refund !== "object" || !refund.id) {
    console.warn(`[WEBHOOK] ⚠️ ${event} — missing refund entity in payload`);
    return { status: "ignored", reason: "Missing refund entity" };
  }

  if (refund.status && refund.status !== "processed") {
    console.warn(`[WEBHOOK] ⚠️ ${event} received with non-processed status="${refund.status}"`);
    return { status: "quarantined", reason: `Refund status is "${refund.status}", expected "processed"` };
  }

  const refundId = refund.id;
  const amount = Number(refund.amount);
  if (!Number.isInteger(amount) || amount <= 0) {
    return { status: "quarantined", reason: "Invalid positive refund amount required" };
  }

  const { order, mismatchReason } = await resolveOrderForRefund(refund);
  if (!order) {
    console.warn(`[WEBHOOK] ⚠️ ${event} skipped: ${mismatchReason}`);
    return { status: "ignored", reason: mismatchReason };
  }

  let computedFullRefund = false;
  let computedCumulative = 0;
  let computedManualReview = false;
  let alreadyFinalizedThisRefund = false;

  const casRes = await updateOrderRefundWithCas(order._id, (current) => {
    const nextRefunds = cloneRefundEntries(current.refunds);
    const idx = nextRefunds.findIndex((r) => r.refundId === refundId);

    if (idx >= 0) {
      if (nextRefunds[idx].status === "Processed") {
        alreadyFinalizedThisRefund = true;
        return {
          abort: true,
          reason: "Refund already processed",
        };
      }
      nextRefunds[idx].status = "Processed";
      nextRefunds[idx].amount = amount;
      nextRefunds[idx].processedAt = new Date();
      nextRefunds[idx].error = null;
    } else {
      nextRefunds.push({
        refundId,
        amount,
        status: "Processed",
        reason: refund.notes?.reason || "Gateway refund processed",
        createdAt: new Date(),
        processedAt: new Date(),
      });
    }

    const cumulativeRefundedPaise = nextRefunds
      .filter((r) => r.status === "Processed")
      .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

    const isOverRefunded = cumulativeRefundedPaise > current.totalAmount;
    const isFullRefund = cumulativeRefundedPaise >= current.totalAmount;
    const isAlreadyCancelled = current.orderStatus === "Cancelled";
    const needsManualRestockReview = isFullRefund && !isAlreadyCancelled;

    computedCumulative = cumulativeRefundedPaise;
    computedFullRefund = isFullRefund;
    computedManualReview = needsManualRestockReview;

    return {
      $set: {
        refundId,
        refundStatus: "Processed",
        refundAmount: cumulativeRefundedPaise,
        refundError: null,
        refunds: nextRefunds,
        ...(isOverRefunded ? { requiresReconciliation: true } : {}),
        ...(needsManualRestockReview ? { requiresManualRestockReview: true } : {}),
        "refundReservation.inFlight": false,
        "refundReservation.lockHolder": null,
        "refundReservation.leaseExpiresAt": null,
        "refundReservation.state": "completed",
      },
      $push: {
        webhookEvents: {
          $each: [{ event, timestamp: new Date(), payloadHash }],
          $slice: -50,
        },
      },
    };
  });

  if (alreadyFinalizedThisRefund && casRes.order) {
    const existing = casRes.order;
    if (existing.orderStatus === "Cancelled" && existing.refundAmount >= existing.totalAmount && existing.inventoryDecremented) {
      await restoreOrderInventoryAtomic(existing._id);
    }
    return { status: "processed" };
  }

  if (casRes.updated && casRes.order) {
    const updatedOrder = casRes.order;
    console.log(
      `[WEBHOOK] ✅ Refund PROCESSED via webhook: ${updatedOrder.orderId} | ` +
      `Refund: ${refundId} | Cumulative: ${computedCumulative}/${updatedOrder.totalAmount} paise`
    );

    // Only permit transactional stock restoration when order is legitimately Cancelled & full refund settled
    if (updatedOrder.orderStatus === "Cancelled" && computedFullRefund) {
      await restoreOrderInventoryAtomic(updatedOrder._id);
      if (!updatedOrder.cancellationEmailSent) {
        await sendOrderCancellationEmail(updatedOrder);
      }
    } else if (computedManualReview) {
      console.warn(
        `[WEBHOOK] ℹ️ Full refund processed on uncancelled order ${updatedOrder.orderId} (status=${updatedOrder.orderStatus}) — inventory NOT auto-restocked`
      );
    }

    return { status: "processed" };
  }

  return { status: "ignored", reason: casRes.reason || "Order update did not match" };
};

// ═══════════════════════════════════════════════════════════════════════════════
// Handler: refund.failed
//
// Marks only the failed refund entry under optimistic CAS (__v) without downgrading
// any Processed refund or overwriting concurrent refund entries.
// ═══════════════════════════════════════════════════════════════════════════════
const handleRefundFailed = async (event, payloadData, eventId, payloadHash) => {
  const refund = payloadData?.refund?.entity;
  if (!refund || typeof refund !== "object" || !refund.id) {
    return { status: "ignored", reason: "Missing refund entity" };
  }

  const refundId = refund.id;
  const errorDescription = refund.error_description || "Refund failed on payment gateway";

  const { order, mismatchReason } = await resolveOrderForRefund(refund);
  if (!order) {
    console.warn(`[WEBHOOK] ⚠️ ${event} skipped: ${mismatchReason}`);
    return { status: "ignored", reason: mismatchReason };
  }

  const casRes = await updateOrderRefundWithCas(order._id, (current) => {
    const nextRefunds = cloneRefundEntries(current.refunds);
    const idx = nextRefunds.findIndex((r) => r.refundId === refundId);

    if (idx >= 0) {
      if (nextRefunds[idx].status === "Processed") {
        return {
          abort: true,
          staleProcessed: true,
          reason: `Refund ${refundId} already Processed; ignoring stale failure`,
        };
      }
      nextRefunds[idx].status = "Failed";
      nextRefunds[idx].error = errorDescription;
      nextRefunds[idx].failedAt = new Date();
    } else {
      nextRefunds.push({
        refundId,
        amount: Number(refund.amount) || 0,
        status: "Failed",
        error: errorDescription,
        createdAt: new Date(),
        failedAt: new Date(),
      });
    }

    const hasProcessedRefund =
      current.refundStatus === "Processed" || nextRefunds.some((r) => r.status === "Processed");

    return {
      $set: {
        refunds: nextRefunds,
        ...(hasProcessedRefund
          ? {}
          : {
              refundStatus: "Failed",
              refundError: errorDescription,
              "refundReservation.inFlight": false,
              "refundReservation.lockHolder": null,
              "refundReservation.leaseExpiresAt": null,
              "refundReservation.state": "rejected_by_gateway",
              "refundReservation.lastError": errorDescription,
            }),
      },
      $push: {
        webhookEvents: {
          $each: [{ event, timestamp: new Date(), payloadHash }],
          $slice: -50,
        },
      },
    };
  });

  if (casRes.staleProcessed) {
    return { status: "ignored", reason: casRes.reason };
  }

  if (casRes.updated && casRes.order) {
    console.warn(
      `[WEBHOOK] ❌ Refund FAILED via webhook: ${casRes.order.orderId} | Refund: ${refundId} | Error: ${errorDescription}`
    );
    return { status: "processed" };
  }

  return { status: "ignored", reason: casRes.reason || "Order not updated for refund.failed" };
};

module.exports = { handleWebhook };
