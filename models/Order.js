// ─────────────────────────────────────────────────────────────────────────────
// models/Order.js
//
// AMBIENCE — Order Schema (Mongoose)
//
// Stores order data with Razorpay payment references.
// SECURITY: Only Razorpay IDs and payment status are stored.
//           No raw financial data (card numbers, CVVs, etc.) ever touches
//           this model — enforced by paymentGuard middleware.
//
// Fields:
//   • orderId       — Auto-generated "AMB-" prefixed unique order ID
//   • user          — Reference to User model (authenticated via JWT)
//   • items[]       — Snapshot of purchased products at time of order
//   • amount/tax    — Financial summary in paise (INR × 100)
//   • razorpay_*    — Razorpay reference IDs only
//   • paymentStatus — Pending | Success | Failed
//   • orderStatus   — Confirmed → Processing → Shipped → Delivered | Cancelled
// ─────────────────────────────────────────────────────────────────────────────

const mongoose = require("mongoose");
const crypto = require("crypto");

// ── Order Item Subdocument ──────────────────────────────────────────────────
const orderItemSchema = new mongoose.Schema(
  {
    productId: {
      type: String,
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    brand: {
      type: String,
      trim: true,
      default: "",
    },
    category: {
      type: String,
      trim: true,
      default: "",
    },
    priceINR: {
      type: Number,
      required: true,
      min: 0,
    },
    qty: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    imageUrl: {
      type: String,
      trim: true,
      default: "",
    },
    variantId: {
      type: String,
      trim: true,
      default: null,
    },
    variantSelection: {
      styleName: { type: String, trim: true, default: null },
      size: { type: String, trim: true, default: null },
      color: { type: String, trim: true, default: null },
      configuration: { type: String, trim: true, default: null },
      selectedColor: { type: String, trim: true, default: null },
      selectedStorage: { type: String, trim: true, default: null },
    },
    inventoryTarget: {
      type: String,
      enum: ["product", "variant", "untracked", "shortfall", null],
      default: null,
    },
    inventoryState: {
      type: String,
      enum: ["pending", "decremented", "untracked", "shortfall", "restored"],
      default: "pending",
    },
  },
  { _id: false }
);

// ── Refund Ledger Subdocument ───────────────────────────────────────────────
const refundEntrySchema = new mongoose.Schema(
  {
    refundId: { type: String, required: true, trim: true },
    amount: { type: Number, required: true, min: 0 }, // in paise
    status: {
      type: String,
      enum: ["Initiated", "Processed", "Failed"],
      default: "Initiated",
    },
    reason: { type: String, trim: true, default: null },
    error: { type: String, trim: true, default: null },
    createdAt: { type: Date, default: Date.now },
    processedAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
  },
  { _id: false }
);

// ── Payment Conflict Subdocument ────────────────────────────────────────────
const paymentConflictSchema = new mongoose.Schema(
  {
    paymentId: { type: String, trim: true, default: null },
    amount: { type: Number, default: null },
    currency: { type: String, trim: true, default: null },
    event: { type: String, trim: true, default: null },
    eventId: { type: String, trim: true, default: null },
    reason: { type: String, trim: true, required: true },
    detectedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

// ── Shipping Address Subdocument ────────────────────────────────────────────
const shippingAddressSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true, default: "Home" },
    street: { type: String, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    zip: { type: String, trim: true },
    country: { type: String, trim: true, default: "India" },
  },
  { _id: false }
);

// ── Order Schema ────────────────────────────────────────────────────────────
const orderSchema = new mongoose.Schema(
  {
    orderId: {
      type: String,
      unique: true,
      index: true,
      default: () => {
        const timestamp = Date.now().toString(36).toUpperCase();
        const random = crypto.randomBytes(3).toString("hex").toUpperCase();
        return `AMB-${timestamp}-${random}`;
      },
    },

    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    userEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },

    items: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: (arr) => arr.length > 0,
        message: "Order must contain at least one item.",
      },
    },

    // ── Financial Summary (amounts in paise = INR × 100) ──────────────────
    amount: {
      type: Number,
      required: true,
      min: 100, // Minimum ₹1
    },

    taxAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    totalAmount: {
      type: Number,
      required: true,
      min: 100,
    },

    currency: {
      type: String,
      default: "INR",
      enum: ["INR"],
    },

    // ── Razorpay References (IDs only — NEVER raw payment data) ───────────
    razorpay_order_id: {
      type: String,
      required: true,
      index: true,
    },

    razorpay_payment_id: {
      type: String,
      default: null,
    },

    razorpay_signature: {
      type: String,
      default: null,
    },

    // ── Webhook Verification (set by webhook handler) ─────────────────────
    webhookVerified: {
      type: Boolean,
      default: false,
    },

    webhookEvents: [
      {
        event: { type: String, required: true },
        timestamp: { type: Date, default: Date.now },
        payloadHash: { type: String },
        _id: false,
      },
    ],

    // ── Refund Tracking ───────────────────────────────────────────────────
    refundStatus: {
      type: String,
      enum: ["None", "Initiated", "Processed", "Failed"],
      default: "None",
    },

    refundId: {
      type: String,
      default: null,
    },

    refundAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    refundError: {
      type: String,
      default: null,
    },

    refunds: {
      type: [refundEntrySchema],
      default: [],
    },

    refundReservation: {
      inFlight: { type: Boolean, default: false },
      lockHolder: { type: String, default: null },
      leaseExpiresAt: { type: Date, default: null },
      state: {
        type: String,
        enum: ["idle", "reserving", "unknown_outcome", "completed", "rejected_by_gateway"],
        default: "idle",
      },
      actor: { type: String, default: null },
      startedAt: { type: Date, default: null },
      lastError: { type: String, default: null },
    },

    requiresReconciliation: {
      type: Boolean,
      default: false,
      index: true,
    },

    requiresRefundReview: {
      type: Boolean,
      default: false,
    },

    requiresManualRestockReview: {
      type: Boolean,
      default: false,
    },

    paymentConflicts: {
      type: [paymentConflictSchema],
      default: [],
    },

    lastPaymentFailure: {
      paymentId: { type: String, default: null },
      code: { type: String, default: null },
      description: { type: String, default: null },
      at: { type: Date, default: null },
    },

    // ── Inventory Tracking ────────────────────────────────────────────────
    inventoryDecremented: {
      type: Boolean,
      default: false,
    },
    inventoryShortfall: {
      type: Boolean,
      default: false,
    },
    inventoryShortfallDetails: {
      type: Array,
      default: [],
    },
    stockRestoredAt: {
      type: Date,
      default: null,
    },
    confirmationEmailSent: {
      type: Boolean,
      default: false,
    },
    adminNotificationEmailSent: {
      type: Boolean,
      default: false,
    },
    shippingEmailSent: {
      type: Boolean,
      default: false,
    },
    deliveryEmailSent: {
      type: Boolean,
      default: false,
    },
    cancellationEmailSent: {
      type: Boolean,
      default: false,
    },

    // ── Status Tracking ───────────────────────────────────────────────────
    paymentStatus: {
      type: String,
      enum: {
        values: ["Pending", "Success", "Failed"],
        message: "{VALUE} is not a valid payment status",
      },
      default: "Pending",
      index: true,
    },

    orderStatus: {
      type: String,
      enum: {
        values: ["Confirmed", "Processing", "Shipped", "Out for Delivery", "Delivered", "Cancelled"],
        message: "{VALUE} is not a valid order status",
      },
      default: "Confirmed",
    },
    cancellationReason: {
      type: String,
      trim: true,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },

    // ── Shipping ──────────────────────────────────────────────────────────
    shippingAddress: {
      type: shippingAddressSchema,
      default: null,
    },

    invoiceNumber: { type: String, unique: true, sparse: true },
    invoiceDate: { type: Date },
    deliveryLocation: {
      lat: { type: Number },
      lng: { type: Number },
      formattedAddress: { type: String, default: '' }
    },
    carrier: { type: String, trim: true, default: '' },
    trackingNumber: { type: String, trim: true, default: '' },
    trackingUrl: { type: String, trim: true, default: '' },
    shippedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },

    // ── Metadata ──────────────────────────────────────────────────────────
    paidAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// ── Compound Indexes for webhook atomicity ──────────────────────────────────
orderSchema.index({ razorpay_order_id: 1, paymentStatus: 1 });

// ── Pre-save Hook: Auto-generate invoiceNumber ──────────────────────────────
orderSchema.pre('save', function (next) {
  if (this.isModified('paymentStatus') && this.paymentStatus === 'Success' && !this.invoiceNumber) {
    const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = require('crypto').randomBytes(4).toString('hex').toUpperCase();
    this.invoiceNumber = `AMB-${d}-${rand}`;
    this.invoiceDate = new Date();
  }
  next();
});

// ── Virtual: itemCount ──────────────────────────────────────────────────────
orderSchema.virtual("itemCount").get(function () {
  return this.items.reduce((sum, item) => sum + item.qty, 0);
});

// ── Virtual: displayAmount (INR formatted) ──────────────────────────────────
orderSchema.virtual("displayAmount").get(function () {
  return "₹" + (this.totalAmount / 100).toLocaleString("en-IN");
});

// ── Method: toSafeObject ────────────────────────────────────────────────────
// Returns order data safe for frontend consumption.
orderSchema.methods.toSafeObject = function () {
  return {
    _id: this._id,
    orderId: this.orderId,
    items: this.items,
    amount: this.amount,
    taxAmount: this.taxAmount,
    totalAmount: this.totalAmount,
    currency: this.currency,
    paymentStatus: this.paymentStatus,
    orderStatus: this.orderStatus,
    shippingAddress: this.shippingAddress,
    razorpay_order_id: this.razorpay_order_id,
    razorpay_payment_id: this.razorpay_payment_id,
    itemCount: this.itemCount,
    displayAmount: this.displayAmount,
    refundStatus: this.refundStatus,
    refundId: this.refundId,
    refundAmount: this.refundAmount,
    inventoryDecremented: this.inventoryDecremented,
    inventoryShortfall: this.inventoryShortfall,
    confirmationEmailSent: this.confirmationEmailSent,
    adminNotificationEmailSent: this.adminNotificationEmailSent,
    shippingEmailSent: this.shippingEmailSent,
    deliveryEmailSent: this.deliveryEmailSent,
    cancellationEmailSent: this.cancellationEmailSent,
    cancellationReason: this.cancellationReason,
    cancelledAt: this.cancelledAt,
    carrier: this.carrier,
    trackingNumber: this.trackingNumber,
    trackingUrl: this.trackingUrl,
    shippedAt: this.shippedAt,
    deliveredAt: this.deliveredAt,
    paidAt: this.paidAt,
    createdAt: this.createdAt,
  };
};

const Order = mongoose.model("Order", orderSchema);

module.exports = Order;
