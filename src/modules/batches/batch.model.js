import mongoose from "mongoose";

/**
 * Harvest Batch model.
 *
 * A batch is one operator's upcoming harvest of a crop, offered for
 * pre-order (e.g. "500 kg of Rice, harvest on 2026-08-10, 45/kg").
 *
 * Snapshot fields: `cropName`/`category` copy the crop's values at
 * creation time, and `operatorName`/`operatorEmail`/`farmName` copy the
 * operator's details from their (server-side) user record. Snapshots
 * stay readable even if the crop or user record later changes, and the
 * client can never forge them. `cropId` and `operatorId` are the real
 * references used for joins and ownership checks.
 *
 * Inventory: `availableKg` starts equal to `totalKg`. Future
 * order/payment code MUST change it with atomic updates (see
 * decreaseAvailableKg in batch.service.js), never read-subtract-save.
 */
export const BATCH_STATUSES = ["open", "dispatched", "delivered", "cancelled"];

const batchSchema = new mongoose.Schema(
  {
    cropId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Crop",
      required: true,
      index: true,
    },
    cropName: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    title: {
      type: String,
      required: [true, "Batch title is required"],
      trim: true,
    },
    description: {
      type: String,
      required: [true, "Batch description is required"],
      trim: true,
    },
    image: {
      type: String,
      required: [true, "Batch image is required"],
      trim: true,
    },
    district: {
      type: String,
      required: [true, "District is required"],
      trim: true,
    },
    harvestDate: {
      type: Date,
      required: [true, "Harvest date is required"],
    },
    totalKg: {
      type: Number,
      required: [true, "Total quantity (kg) is required"],
      min: [1, "Total quantity must be at least 1 kg"],
      validate: {
        validator: Number.isInteger,
        message: "Total quantity must be a whole number",
      },
    },
    // Physically UNSOLD stock (totalKg - paid/deducted). Unchanged
    // meaning since the batches module began — C1's soldKg derivation
    // (totalKg - availableKg) depends on it.
    availableKg: {
      type: Number,
      required: true,
      min: [0, "Available quantity cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Available quantity must be a whole number",
      },
    },
    // Stock currently RESERVED by pending_payment orders (H2). Stock
    // available for NEW reservations = availableKg - reservedKg,
    // enforced atomically at reservation time. Settlement converts a
    // reservation into a deduction (both counters down, in the C2
    // transaction); verified failure/expiry releases it back.
    reservedKg: {
      type: Number,
      default: 0,
      min: [0, "Reserved quantity cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Reserved quantity must be a whole number",
      },
    },
    pricePerKg: {
      type: Number,
      required: [true, "Price per kg is required"],
      min: [0.01, "Price per kg must be positive"],
    },
    minOrderKg: {
      type: Number,
      required: [true, "Minimum order quantity is required"],
      min: [1, "Minimum order must be at least 1 kg"],
      validate: {
        validator: Number.isInteger,
        message: "Minimum order must be a whole number",
      },
    },
    deliveryCharge: {
      type: Number,
      default: 0,
      min: [0, "Delivery charge cannot be negative"],
    },
    status: {
      type: String,
      enum: BATCH_STATUSES,
      default: "open",
    },
    // Owner reference (server-set from the authenticated user). Needed
    // for ownership checks; clients can never set it.
    operatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    operatorName: { type: String, required: true, trim: true },
    operatorEmail: { type: String, required: true, trim: true },
    farmName: { type: String, default: "", trim: true },
  },
  { timestamps: true, versionKey: false }
);

// Common lookups: public browsing (status + category/district/price),
// crop pages, and the operator's own list.
batchSchema.index({ status: 1, createdAt: -1 });
batchSchema.index({ category: 1 });
batchSchema.index({ district: 1 });
batchSchema.index({ pricePerKg: 1 });

const Batch = mongoose.model("Batch", batchSchema);

export default Batch;
