// ─────────────────────────────────────────────────────────────────────────────
// models/InventoryOperation.js
//
// AMBIENCE — Transactional Per-Item Inventory Operation Ledger
//
// Purpose:
//   • Committed atomically inside the SAME MongoDB transaction as Product stock
//     updates and Order item inventoryState updates.
//   • Unique operation identity per order item and operation type
//     ("decrement:<orderId>:<itemIndex>" / "restore:<orderId>:<itemIndex>")
//     guarantees mid-loop crashes can resume without double-decrementing or
//     double-restoring stock.
// ─────────────────────────────────────────────────────────────────────────────

const mongoose = require("mongoose");

const inventoryOperationSchema = new mongoose.Schema(
  {
    operationKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    itemIndex: {
      type: Number,
      required: true,
      min: 0,
    },
    operationType: {
      type: String,
      enum: ["decrement", "restore"],
      required: true,
    },
    productId: {
      type: String,
      required: true,
      trim: true,
    },
    variantId: {
      type: String,
      trim: true,
      default: null,
    },
    qty: {
      type: Number,
      required: true,
      min: 1,
    },
    inventoryTarget: {
      type: String,
      enum: ["product", "variant", "untracked", "shortfall"],
      required: true,
    },
    status: {
      type: String,
      enum: ["committed"],
      default: "committed",
    },
  },
  {
    timestamps: true,
  }
);

inventoryOperationSchema.index(
  { order: 1, operationType: 1, itemIndex: 1 },
  { unique: true }
);

const InventoryOperation = mongoose.model("InventoryOperation", inventoryOperationSchema);

module.exports = InventoryOperation;
