import mongoose from "mongoose";

/**
 * Payment model — one record per SSLCommerz transaction attempt that
 * reached an outcome (VALID / FAILED / CANCELLED).
 *
 * Records are created only from callbacks, after the transaction is
 * matched to our order (and, for VALID, after server-side validation
 * against SSLCommerz). `tranId` is unique: a transaction can never be
 * recorded twice, which is one half of callback idempotency (the
 * other half is the atomic order claim in payment.service.js).
 * Amounts and identities are snapshots from the order — never taken
 * from callback payloads.
 */
export const PAYMENT_STATUSES = ["VALID", "FAILED", "CANCELLED"];

const paymentSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    batchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Batch",
      required: true,
      index: true,
    },
    tranId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    valId: { type: String, default: "", trim: true },
    amount: {
      type: Number,
      required: true,
      min: [0, "Amount cannot be negative"],
    },
    currency: {
      type: String,
      enum: ["BDT"],
      default: "BDT",
      required: true,
    },
    status: {
      type: String,
      enum: PAYMENT_STATUSES,
      required: true,
    },
    cardType: { type: String, default: "", trim: true },
    buyerEmail: { type: String, required: true, trim: true },
    operatorEmail: { type: String, required: true, trim: true },
    cropName: { type: String, required: true, trim: true },
  },
  { timestamps: true, versionKey: false }
);

paymentSchema.index({ orderId: 1, createdAt: -1 });
paymentSchema.index({ status: 1 });

const Payment = mongoose.model("Payment", paymentSchema);

export default Payment;
