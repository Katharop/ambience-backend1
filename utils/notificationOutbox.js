// ─────────────────────────────────────────────────────────────────────────────
// utils/notificationOutbox.js
//
// AMBIENCE — Durable At-Least-Once Order Notification Dispatcher
//
// Guarantees:
//   • Notification outbox rows have unique (order, type) / dedupeKey identity.
//   • Concurrent upsert E11000 races recover cleanly by re-fetching dedupeKey.
//   • Created ONLY AFTER the triggering business transaction commits.
//   • Lease-based atomic claiming prevents concurrent duplicate sends across
//     /api/payment/verify, /api/payment/webhook, and durable recovery runs.
//   • Bounded exponential backoff (nextRetryAt) + maxAttempts limit retries cleanly.
//   • Suppresses synthetic "@ambience.phone" placeholder destinations cleanly.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require("crypto");
const NotificationOutbox = require("../models/NotificationOutbox");
const Order = require("../models/Order");
const { sendEmail } = require("./emailService");

const LEASE_TTL_MS = 30 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 15 * 1000;
const RETRY_MAX_DELAY_MS = 30 * 60 * 1000;

const isSyntheticPhonePlaceholder = (email) =>
  typeof email === "string" && email.trim().toLowerCase().endsWith("@ambience.phone");

const isDeliverableEmail = (email) =>
  typeof email === "string" &&
  email.includes("@") &&
  !isSyntheticPhonePlaceholder(email);

const computeRetryDelayMs = (attempts = 1) =>
  Math.min(
    RETRY_MAX_DELAY_MS,
    RETRY_BASE_DELAY_MS * Math.pow(2, Math.max(0, Number(attempts || 1) - 1))
  );

/**
 * Shared atomic lease-claim + email dispatch + state finalization for one outbox key.
 * Enforces safe at-least-once delivery: if a crash occurs after provider HTTP acceptance
 * before status="sent" commits, lease expiration (30s) allows retry recovery.
 */
const claimAndDispatchOutboxRow = async ({
  dedupeKey,
  orderId,
  orderDisplayId = "",
  type,
  recipient,
  subject,
  html,
  text,
  logLabel,
  orderFlagField,
  orderRef = null,
}) => {
  const normalizedRecipient = typeof recipient === "string" ? recipient.trim() : "";
  if (!isDeliverableEmail(normalizedRecipient)) {
    await NotificationOutbox.updateOne(
      { dedupeKey, status: { $ne: "sent" } },
      { $set: { status: "suppressed", leaseHolder: null, leaseExpiresAt: null } }
    );
    return {
      dispatched: false,
      suppressed: true,
      reason: isSyntheticPhonePlaceholder(normalizedRecipient)
        ? "Synthetic phone placeholder email suppressed"
        : "Missing or invalid recipient email",
    };
  }

  if (!subject || (!html && !text)) {
    return { dispatched: false, skipped: true, reason: "Missing email message payload" };
  }

  const now = new Date();
  const leaseHolder = `worker_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const leaseExpiresAt = new Date(now.getTime() + LEASE_TTL_MS);

  const claimed = await NotificationOutbox.findOneAndUpdate(
    {
      dedupeKey,
      status: { $nin: ["sent", "suppressed", "exhausted"] },
      $or: [
        { status: { $in: ["pending", "retryable"] } },
        { status: "sending", leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: "sending",
        leaseHolder,
        leaseExpiresAt,
        recipient: normalizedRecipient,
        subject: subject || "",
        html: html || "",
        text: text || "",
        logLabel: logLabel || "",
        ...(orderFlagField ? { orderFlagField } : {}),
        lastError: null,
      },
      $inc: { attempts: 1 },
    },
    { new: true }
  );

  if (!claimed) {
    return { dispatched: false, skipped: true };
  }

  try {
    const providerRes = await sendEmail({
      to: claimed.recipient,
      subject: claimed.subject || subject,
      html: claimed.html || html,
      text: claimed.text || text,
      logLabel: claimed.logLabel || logLabel || type,
    });

    await NotificationOutbox.updateOne(
      { _id: claimed._id, leaseHolder },
      {
        $set: {
          status: "sent",
          sentAt: new Date(),
          nextRetryAt: null,
          providerMessageId: providerRes?.id || null,
          leaseHolder: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      }
    );

    const targetFlag = claimed.orderFlagField || orderFlagField;
    if (targetFlag && orderId) {
      await Order.updateOne({ _id: orderId }, { $set: { [targetFlag]: true } });
      if (orderRef) orderRef[targetFlag] = true;
    }

    return { dispatched: true, sent: true, messageId: providerRes?.id || null };
  } catch (sendErr) {
    const maxAttempts = claimed.maxAttempts || DEFAULT_MAX_ATTEMPTS;
    const isExhausted = (claimed.attempts || 1) >= maxAttempts;
    const nextRetryAt = isExhausted
      ? null
      : new Date(Date.now() + computeRetryDelayMs(claimed.attempts || 1));

    await NotificationOutbox.updateOne(
      { _id: claimed._id, leaseHolder },
      {
        $set: {
          status: isExhausted ? "exhausted" : "retryable",
          lastError: sendErr?.message || "Notification dispatch failed",
          nextRetryAt,
          leaseHolder: null,
          leaseExpiresAt: null,
        },
      }
    );

    console.warn(
      `[EMAIL] ${claimed.logLabel || logLabel || type} failed (${isExhausted ? "exhausted" : "retryable"}) for ${orderDisplayId || orderId}:`,
      sendErr?.message
    );
    return {
      dispatched: false,
      retryable: !isExhausted,
      exhausted: isExhausted,
      nextRetryAt,
      error: sendErr?.message,
    };
  }
};

/**
 * Enqueue (handling concurrent E11000 upserts cleanly) and attempt leased delivery.
 * Must be called strictly AFTER the triggering business transaction commits.
 */
const enqueueAndDispatchOrderNotification = async ({
  order,
  type,
  recipient,
  subject,
  html,
  text,
  logLabel,
  orderFlagField,
}) => {
  if (!order || !order._id || !type) {
    return { dispatched: false, reason: "Missing order or notification type" };
  }

  const normalizedRecipient = typeof recipient === "string" ? recipient.trim() : "";
  const dedupeKey = `order:${String(order._id)}:${type}`;
  const deliverable = isDeliverableEmail(normalizedRecipient);

  if (orderFlagField && order[orderFlagField] === true) {
    return { dispatched: false, alreadySent: true };
  }

  const initialStatus = deliverable ? "pending" : "suppressed";

  let outboxRow = null;
  try {
    outboxRow = await NotificationOutbox.findOneAndUpdate(
      { dedupeKey },
      {
        $setOnInsert: {
          dedupeKey,
          order: order._id,
          type,
          recipient: normalizedRecipient,
          subject: subject || "",
          html: html || "",
          text: text || "",
          logLabel: logLabel || "",
          orderFlagField: orderFlagField || null,
          status: initialStatus,
          attempts: 0,
          maxAttempts: DEFAULT_MAX_ATTEMPTS,
          nextRetryAt: null,
        },
      },
      { upsert: true, new: true }
    );
  } catch (upsertErr) {
    if (upsertErr?.code !== 11000) {
      throw upsertErr;
    }
    // Concurrent caller won the initial upsert; observe existing record cleanly.
    outboxRow = await NotificationOutbox.findOne({ dedupeKey });
    if (!outboxRow) {
      throw upsertErr;
    }
  }

  if (outboxRow?.status === "sent") {
    if (orderFlagField && !order[orderFlagField]) {
      await Order.updateOne({ _id: order._id }, { $set: { [orderFlagField]: true } });
      order[orderFlagField] = true;
    }
    return { dispatched: false, alreadySent: true };
  }

  if (!deliverable || outboxRow?.status === "suppressed") {
    return {
      dispatched: false,
      suppressed: true,
      reason: isSyntheticPhonePlaceholder(normalizedRecipient)
        ? "Synthetic phone placeholder email suppressed"
        : "Missing or invalid recipient email",
    };
  }

  if (outboxRow?.status === "exhausted") {
    return { dispatched: false, exhausted: true };
  }

  return await claimAndDispatchOutboxRow({
    dedupeKey,
    orderId: order._id,
    orderDisplayId: order.orderId || "",
    type,
    recipient: normalizedRecipient,
    subject: subject || outboxRow?.subject || "",
    html: html || outboxRow?.html || "",
    text: text || outboxRow?.text || "",
    logLabel: logLabel || outboxRow?.logLabel || type,
    orderFlagField: orderFlagField || outboxRow?.orderFlagField || null,
    orderRef: order,
  });
};

/**
 * Bounded durable recovery sweep for pending, retryable, and lease-expired outbox entries.
 * Intended to be invoked by authenticated cron/admin trigger (/api/admin/notifications/retry)
 * or durable operational hooks rather than relying solely on an in-memory setInterval.
 */
const recoverRetryableNotifications = async ({
  limit = 20,
  forceIgnoreBackoff = false,
  now = new Date(),
} = {}) => {
  const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 50);
  const candidates = await NotificationOutbox.find({
    status: { $in: ["pending", "retryable", "sending"] },
  })
    .sort({ createdAt: 1 })
    .limit(safeLimit * 2)
    .lean();

  const summary = {
    scanned: 0,
    attempted: 0,
    sent: 0,
    retryable: 0,
    exhausted: 0,
    skipped: 0,
  };

  for (const row of candidates || []) {
    if (summary.attempted >= safeLimit) break;
    summary.scanned++;

    if (!row || !row.dedupeKey) continue;
    const isExpiredLease =
      row.status === "sending" &&
      row.leaseExpiresAt &&
      new Date(row.leaseExpiresAt).getTime() <= now.getTime();
    const isDueRetry =
      ["pending", "retryable"].includes(row.status) &&
      (forceIgnoreBackoff || !row.nextRetryAt || new Date(row.nextRetryAt).getTime() <= now.getTime());

    if (!isExpiredLease && !isDueRetry) {
      summary.skipped++;
      continue;
    }

    summary.attempted++;
    const res = await claimAndDispatchOutboxRow({
      dedupeKey: row.dedupeKey,
      orderId: row.order,
      type: row.type,
      recipient: row.recipient,
      subject: row.subject,
      html: row.html,
      text: row.text,
      logLabel: row.logLabel || row.type,
      orderFlagField: row.orderFlagField || null,
    });

    if (res.sent) summary.sent++;
    else if (res.exhausted) summary.exhausted++;
    else if (res.retryable) summary.retryable++;
    else summary.skipped++;
  }

  return summary;
};

module.exports = {
  enqueueAndDispatchOrderNotification,
  recoverRetryableNotifications,
  isDeliverableEmail,
  isSyntheticPhonePlaceholder,
  computeRetryDelayMs,
  LEASE_TTL_MS,
  DEFAULT_MAX_ATTEMPTS,
};
