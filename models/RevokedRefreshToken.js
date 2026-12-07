// ─────────────────────────────────────────────────────────────────────────────
// models/RevokedRefreshToken.js
//
// AMBIENCE — Durable Refresh Token JTI Blacklist & Rotation Ledger
//
// Purpose:
//   • Persists rotated / logged-out refresh token JTIs across server restarts
//     and across multiple backend instances using existing MongoDB infrastructure.
//   • Enforces single-use refresh rotation atomically via unique jti index.
//   • Automatically expires old entries via MongoDB TTL index at expiresAt.
// ─────────────────────────────────────────────────────────────────────────────

const mongoose = require("mongoose");

const revokedRefreshTokenSchema = new mongoose.Schema(
  {
    jti: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    userId: {
      type: String,
      trim: true,
      default: null,
      index: true,
    },
    isGuest: {
      type: Boolean,
      default: false,
    },
    reason: {
      type: String,
      enum: ["rotated", "logout", "password_change", "revoked"],
      default: "rotated",
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
    autoIndex: true,
  }
);

// MongoDB TTL index removes expired JTI entries automatically
revokedRefreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports =
  mongoose.models.RevokedRefreshToken ||
  mongoose.model("RevokedRefreshToken", revokedRefreshTokenSchema);
