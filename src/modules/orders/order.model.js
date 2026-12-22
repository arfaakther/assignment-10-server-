import mongoose from "mongoose";

/**
 * Order model.
 *
 * An order is a buyer's pre-order against one harvest batch. It is
 * created as `pending_payment` / `unpaid` and is ONLY confirmed later,
 * by the future Payments module, after a valid SSLCommerz payment is
 * verified server-side — at which point (and only then) batch
 * inventory is deducted with the atomic helper in batch.service.js.
 * Creating an order never changes inventory and never reserves stock.
 *
 * Snapshots: crop/batch/operator/price details are copied from the
 * batch (and its operator) at purchase time, and buyer identity from
 * the authenticated user record, so the order stays readable and the
 * charged amounts stay provable even if those records later change.
 * `batchId`, `buyerId`, and `operatorId` are the real references used
 * for ownership checks and queries; clients can never set them.
 */
export const ORDER_STATUSES = [
  "pending_payment",
  "confirmed",
  "dispatched",
  "delivered",
  "cancelled",
];

export const PAYMENT_STATUSES = [
  "unpaid",
  "paid",
  "failed",
  "refund_pending",
  "refunded",
];

const orderSchema = new mongoose.Schema(
  {
    batchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Batch",
      required: true,
      index: true,
    },
    // Owner references (server-set; never client-supplied).
    buyerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    operatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    // Snapshots (copied from the batch / user records at order time).
    cropName: { type: String, required: true, trim: true },
    batchTitle: { type: String, required: true, trim: true },
    batchImage: { type: String, required: true, trim: true },
    operatorName: { type: String, required: true, trim: true },
    operatorEmail: { type: String, required: true, trim: true },
    buyerName: { type: String, required: true, trim: true },
    buyerEmail: { type: String, required: true, trim: true },
    // Buyer-supplied delivery details (validated in order.validation.js).
    buyerPhone: {
      type: String,
      required: [true, "Buyer phone is required"],
      trim: true,
    },
    deliveryAddress: {
      type: String,
      required: [true, "Delivery address is required"],
      trim: true,
    },
    district: {
      type: String,
      required: [true, "District is required"],
      trim: true,
    },
    // Pricing snapshot: pricePerKg + deliveryCharge are copied from the
    // batch; totalAmount = quantityKg * pricePerKg + deliveryCharge,
    // always calculated on the server (see order.service.js).
    quantityKg: {
      type: Number,
      required: [true, "Quantity (kg) is required"],
      min: [1, "Quantity must be at least 1 kg"],
      validate: {
        validator: Number.isInteger,
        message: "Quantity must be a whole number",
      },
    },
    pricePerKg: {
      type: Number,
      required: true,
      min: [0.01, "Price per kg must be positive"],
    },
    deliveryCharge: {
      type: Number,
      required: true,
      min: [0, "Delivery charge cannot be negative"],
    },
    totalAmount: {
      type: Number,
      required: true,
      min: [0, "Total amount cannot be negative"],
    },
    status: {
      type: String,
      enum: ORDER_STATUSES,
      default: "pending_payment",
    },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      default: "unpaid",
    },
    // SSLCommerz transaction id. Claimed by the Payments module when a
    // payment attempt is initiated (sparse-unique, so orders without
    // one yet are fine, but a real tran id can never repeat) and
    // cleared again if that attempt fails, so the buyer can retry.
    tranId: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    // Durable inventory-deduction marker (Payments module). Set true in
    // the SAME transaction that deducts batch stock after a validated
    // payment, so a crash can never leave a paid order deducted-but-
    // unmarked or marked-but-undeducted. Backward compatible: orders
    // created before this field lack it (undefined) and are treated as
    // already settled — they are never deducted again. New orders get
    // false until their payment deduction commits.
    inventoryDeducted: {
      type: Boolean,
      default: false,
    },
    inventoryDeductedAt: {
      type: Date,
    },
    // Stock reservation lifecycle (H2): "reserved" while this pending
    // order holds stock (see Batch.reservedKg), then exactly one of
    // "consumed" (paid settlement deducted it) or "released" (verified
    // payment failure, or reservation expiry). Legacy orders created
    // before reservations existed have no value here ("none").
    reservationStatus: {
      type: String,
      enum: ["none", "reserved", "released", "consumed"],
      default: "none",
    },
    reservedAt: {
      type: Date,
    },
    reservationExpiresAt: {
      type: Date,
    },
    reservationReleasedAt: {
      type: Date,
    },
  },
  { timestamps: true, versionKey: false }
);

// Common lookups: buyer's own orders, operator's incoming orders,
// and orders for a batch (used by the batch delete guard).
orderSchema.index({ buyerId: 1, createdAt: -1 });
orderSchema.index({ operatorId: 1, createdAt: -1 });
orderSchema.index({ status: 1 });
orderSchema.index({ paymentStatus: 1 });

const Order = mongoose.model("Order", orderSchema);

export default Order;
