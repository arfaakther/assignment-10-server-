import mongoose from "mongoose";

/**
 * Refund model — one durable case per payment attempt that needs its
 * money returned (insufficient stock after a validated payment, a
 * superseded attempt that was genuinely paid, payment after batch
 * cancellation, reconciliation backfill).
 *
 * Lifecycle: REQUESTED -> PROCESSING -> REFUNDED, with
 * REQUESTED/PROCESSING -> FAILED for gateway-verified failures
 * (retryable back to PROCESSING). A refund is only ever marked
 * REFUNDED after the gateway status query confirms it — never on
 * request submission alone. `paymentTranId` is unique: exactly one
 * full-amount case per payment attempt, so cumulative refunds for an
 * attempt can never exceed what was captured. Amounts/identities are
 * snapshots from the payment/order — never from client input.
 */
export const REFUND_STATUSES = ["REQUESTED", "PROCESSING", "REFUNDED", "FAILED"];

const refundSchema = new mongoose.Schema(
  {
    // Our unique refund reference (also sent to the gateway as
    // refund_trans_id / refe_id so retries dedupe gateway-side).
    refundRefId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    // Original payment attempt this refund belongs to.
    paymentTranId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    // Gateway bank transaction id used to initiate the refund
    // (from the validation/query responses; never client-supplied).
    bankTranId: { type: String, default: "", trim: true },
    amount: {
      type: Number,
      required: true,
      min: [0.01, "Refund amount must be positive"],
    },
    currency: {
      type: String,
      enum: ["BDT"],
      default: "BDT",
      required: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: REFUND_STATUSES,
      default: "REQUESTED",
    },
    // Gateway-issued refund reference (present once the gateway
    // accepts an initiation; required for status queries).
    gatewayRefundRefId: { type: String, default: "", trim: true },
    // Admin who triggered processing, when applicable.
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    // Safe, truncated failure explanation (never credentials).
    failureReason: { type: String, default: "", trim: true },
    processedAt: { type: Date },
    refundedAt: { type: Date },
  },
  { timestamps: true, versionKey: false }
);

refundSchema.index({ status: 1, createdAt: -1 });

const Refund = mongoose.model("Refund", refundSchema);

export default Refund;
