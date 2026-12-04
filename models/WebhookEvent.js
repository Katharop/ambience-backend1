// ─────────────────────────────────────────────────────────────────────────────
// models/WebhookEvent.js
//
// AMBIENCE — Durable Razorpay Webhook Event Deduplication & Quarantine Ledger
//
// Purpose:
//   • Enforces event-level deduplication keyed by a unique Razorpay event ID.
//   • Separates delivery deduplication from business-operation idempotency
//     (e.g., payment.captured vs order.paid both target one Order/Subscription).
//   • Prevents stuck locks on worker crash via lease expiry (lockExpiresAt).
//   • A duplicate returns 200 without re-processing ONLY when status is confirmed
//     terminal ("processed", "ignored", or "quarantined").
// ─────────────────────────────────────────────────────────────────────────────

const mongoose = require("mongoose");

const webhookEventSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    event: {
      type: String,
      required: true,
      trim: true,
    },
    entityType: {
      type: String,
      enum: ["payment", "order", "refund", "subscription", "unknown"],
      default: "unknown",
    },
    entityId: {
      type: String,
      trim: true,
      default: null,
      index: true,
    },
    razorpayOrderId: {
      type: String,
      trim: true,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ["processing", "processed", "retryable", "ignored", "quarantined"],
      default: "processing",
      index: true,
    },
    lockHolder: {
      type: String,
      default: null,
    },
    lockExpiresAt: {
      type: Date,
      default: null,
    },
    attempts: {
      type: Number,
      default: 1,
      min: 1,
    },
    payloadHash: {
      type: String,
      default: null,
    },
    quarantineReason: {
      type: String,
      default: null,
    },
    lastError: {
      type: String,
      default: null,
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

webhookEventSchema.index({ status: 1, lockExpiresAt: 1 });

const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);

module.exports = WebhookEvent;
