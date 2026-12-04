// ─────────────────────────────────────────────────────────────────────────────
// models/NotificationOutbox.js
//
// AMBIENCE — Durable Transactional Notification Outbox
//
// Delivery Semantics:
//   • Safe AT-LEAST-ONCE delivery via unique (order, type) / dedupeKey identity,
//     short-lived send leases, retryable error recovery, and completion tracking.
//   • Outbox records are created ONLY AFTER the corresponding business transaction
//     commits (payment confirmation / cancellation).
//   • Note: Provider HTTP acceptance (Gmail API) and DB completion update cannot
//     share a 2-phase commit; if a crash occurs right after provider acceptance
//     before status="sent" commits, lease expiration allows a safe retry (narrow
//     duplicate-delivery window documented by design).
//   • Synthetic "@ambience.phone" placeholder emails are marked "suppressed" and
//     never dispatched to external email providers.
// ─────────────────────────────────────────────────────────────────────────────

const mongoose = require("mongoose");

const notificationOutboxSchema = new mongoose.Schema(
  {
    dedupeKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
      index: true,
    },
    type: {
      type: String,
      enum: ["confirmation", "adminNewOrder", "cancellation", "shipping", "delivery"],
      required: true,
    },
    recipient: {
      type: String,
      trim: true,
      default: "",
    },
    subject: {
      type: String,
      default: "",
    },
    html: {
      type: String,
      default: "",
    },
    text: {
      type: String,
      default: "",
    },
    logLabel: {
      type: String,
      default: "",
    },
    orderFlagField: {
      type: String,
      default: null,
    },
    status: {
      type: String,
      enum: ["pending", "sending", "sent", "retryable", "suppressed", "exhausted"],
      default: "pending",
      index: true,
    },
    leaseHolder: {
      type: String,
      default: null,
    },
    leaseExpiresAt: {
      type: Date,
      default: null,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
    },
    nextRetryAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: null,
    },
    providerMessageId: {
      type: String,
      default: null,
    },
    sentAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

notificationOutboxSchema.index(
  { order: 1, type: 1 },
  { unique: true, partialFilterExpression: { order: { $type: "objectId" } } }
);
notificationOutboxSchema.index({ status: 1, nextRetryAt: 1, leaseExpiresAt: 1 });

const NotificationOutbox = mongoose.model("NotificationOutbox", notificationOutboxSchema);

module.exports = NotificationOutbox;
