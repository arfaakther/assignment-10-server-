import mongoose from "mongoose";
import Batch from "./batch.model.js";
import Crop from "../crops/crop.model.js";

/**
 * Harvest batch business logic. Controllers handle HTTP; all database
 * and business-rule decisions live here.
 *
 * Rules enforced (AGENTS.md):
 * - Only active crops can be selected for a batch.
 * - Operator identity on a batch always comes from the authenticated
 *   server-side user record, never from the client.
 * - Only open batches can be edited; totalKg can never drop below the
 *   quantity already sold; availableKg is recalculated from sold qty.
 * - Public listing shows open batches by default and never cancelled.
 */

// Allowed forward status moves. delivered/cancelled are terminal.
const STATUS_TRANSITIONS = {
  open: ["dispatched", "cancelled"],
  dispatched: ["delivered", "cancelled"],
  delivered: [],
  cancelled: [],
};

// Turn user input into a safe MongoDB regex (literal text, not a pattern).
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const paginatedQuery = async (filter, { page, limit }, sort = { createdAt: -1 }) => {
  const total = await Batch.countDocuments(filter);
  const batches = await Batch.find(filter)
    .sort(sort)
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();

  return {
    batches,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
};

// The selected crop must exist AND be active (business rule 1).
const getActiveCropOrThrow = async (cropId) => {
  const crop = await Crop.findById(cropId).lean();
  if (!crop) {
    throw httpError(400, "Selected crop does not exist");
  }
  if (!crop.isActive) {
    throw httpError(400, "Selected crop is not active");
  }
  return crop;
};

/**
 * Create a batch for a verified operator.
 * `operator` is the server-side user record (req.user from the auth
 * middleware) — name/email/farm are snapshotted from it, and the
 * client-supplied values (if any) are ignored by validation.
 */
export const createBatch = async (data, operator) => {
  const crop = await getActiveCropOrThrow(data.cropId);

  if (data.minOrderKg > data.totalKg) {
    throw httpError(400, "Minimum order cannot exceed total quantity");
  }

  const batch = await Batch.create({
    ...data,
    cropId: crop._id,
    cropName: crop.name,
    category: crop.category,
    availableKg: data.totalKg,
    status: "open",
    operatorId: operator.id,
    operatorName: operator.name,
    operatorEmail: operator.email,
    farmName: operator.farmName ?? "",
  });
  return batch.toObject();
};

/** Public list: open by default, never cancelled, with filters/sorting. */
export const listPublicBatches = async (query) => {
  const {
    search,
    cropId,
    cropName,
    category,
    district,
    minPrice,
    maxPrice,
    status,
    sort,
  } = query;

  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    throw httpError(400, "Minimum price cannot be greater than maximum price");
  }

  const exactCI = (value) => ({ $regex: `^${escapeRegExp(value)}$`, $options: "i" });

  const filter = {
    status: status ?? "open",
    ...(search
      ? {
          $or: [
            { title: { $regex: escapeRegExp(search), $options: "i" } },
            { cropName: { $regex: escapeRegExp(search), $options: "i" } },
          ],
        }
      : {}),
    ...(cropId ? { cropId } : {}),
    ...(cropName ? { cropName: exactCI(cropName) } : {}),
    ...(category ? { category: exactCI(category) } : {}),
    ...(district ? { district: exactCI(district) } : {}),
    ...(minPrice !== undefined || maxPrice !== undefined
      ? {
          pricePerKg: {
            ...(minPrice !== undefined ? { $gte: minPrice } : {}),
            ...(maxPrice !== undefined ? { $lte: maxPrice } : {}),
          },
        }
      : {}),
  };

  const sortMap = {
    newest: { createdAt: -1 },
    "price-asc": { pricePerKg: 1 },
    price_low_to_high: { pricePerKg: 1 },
    "price-desc": { pricePerKg: -1 },
    price_high_to_low: { pricePerKg: -1 },
  };

  return paginatedQuery(filter, query, sortMap[sort] ?? sortMap.newest);
};

/** Public detail. Cancelled batches are invisible to the public. */
export const getPublicBatchById = async (id) => {
  const batch = await Batch.findById(id).lean();
  if (!batch || batch.status === "cancelled") {
    throw httpError(404, "Batch not found");
  }
  return batch;
};

/** The authenticated operator's own batches (any status). */
export const listOperatorBatches = async (operatorId, query) => {
  const filter = {
    operatorId,
    ...(query.status ? { status: query.status } : {}),
  };
  return paginatedQuery(filter, query);
};

// Load a batch and prove the caller owns it: 404 unknown, 403 not owner.
const getOwnedBatchOrThrow = async (id, operatorId) => {
  const batch = await Batch.findById(id).lean();
  if (!batch) {
    throw httpError(404, "Batch not found");
  }
  if (String(batch.operatorId) !== String(operatorId)) {
    throw httpError(403, "You can only manage your own batches");
  }
  return batch;
};

/**
 * Update a batch (owner only).
 * - Field edits are allowed only while status is "open".
 * - Status may move only along STATUS_TRANSITIONS.
 * - Cancelling is blocked while paid orders exist (see below).
 * - totalKg may not go below what is already sold
 *   (sold = totalKg - availableKg); availableKg is recalculated as
 *   newTotalKg - soldKg, so sold quantity can never be edited directly.
 * The write itself is additionally guarded by the expected owner (and
 * "open" status, when editing fields) in the update filter.
 */
export const updateBatch = async (id, data, operator) => {
  const batch = await getOwnedBatchOrThrow(id, operator.id);

  const updates = { ...data };
  const requestedStatus = updates.status;
  delete updates.status;
  const hasFieldEdits = Object.keys(updates).length > 0;

  if (
    requestedStatus &&
    requestedStatus !== batch.status &&
    !STATUS_TRANSITIONS[batch.status].includes(requestedStatus)
  ) {
    throw httpError(
      409,
      `Cannot change batch status from ${batch.status} to ${requestedStatus}`
    );
  }

  if (hasFieldEdits && batch.status !== "open") {
    throw httpError(409, "Only open batches can be edited");
  }

  // Cancelling a batch with PAID orders would strand money already
  // taken — block it. Paid orders must go through the refund flow
  // first. Unpaid/pending orders do not block: no payment was taken
  // and no inventory deducted for them, and they are left untouched
  // (never deleted, never marked failed) by cancellation.
  if (requestedStatus === "cancelled" && batch.status !== "cancelled") {
    await assertNoPaidOrdersForBatch(id);
  }

  // Changing the crop re-validates it and refreshes the snapshots.
  if (updates.cropId) {
    const crop = await getActiveCropOrThrow(updates.cropId);
    updates.cropName = crop.name;
    updates.category = crop.category;
  }

  const soldKg = batch.totalKg - batch.availableKg;
  const effectiveTotalKg = updates.totalKg ?? batch.totalKg;
  const effectiveMinOrderKg = updates.minOrderKg ?? batch.minOrderKg;

  if (updates.totalKg !== undefined && updates.totalKg < soldKg) {
    throw httpError(
      400,
      `Total quantity cannot be less than the quantity already sold (${soldKg} kg)`
    );
  }
  if (effectiveMinOrderKg > effectiveTotalKg) {
    throw httpError(400, "Minimum order cannot exceed total quantity");
  }
  if (updates.totalKg !== undefined) {
    updates.availableKg = effectiveTotalKg - soldKg;
  }

  if (requestedStatus) {
    updates.status = requestedStatus;
  }

  const updated = await Batch.findOneAndUpdate(
    {
      _id: id,
      operatorId: batch.operatorId,
      // Guard on the status we read: field edits require "open" (already
      // checked above), pure transitions must not race a concurrent
      // status change (e.g. a payment confirming in between).
      status: batch.status,
    },
    { $set: updates },
    { returnDocument: "after", runValidators: true, lean: true }
  );

  if (!updated) {
    // Lost a race with another write (status/ownership changed, or the
    // batch was deleted between our read and this update).
    const current = await Batch.findById(id).lean();
    if (!current) throw httpError(404, "Batch not found");
    if (String(current.operatorId) !== String(operator.id)) {
      throw httpError(403, "You can only manage your own batches");
    }
    throw httpError(
      409,
      "Batch could not be updated because its status changed. Refresh and try again."
    );
  }

  return updated;
};

/**
 * Delete guard: a batch with orders must not be deleted.
 * The Order model (Orders module) references its batch via `batchId`.
 * Any non-cancelled order blocks deletion: a pending/unpaid order has
 * not reserved stock yet, but deleting its batch would still strand
 * it. Cancelled orders (e.g. failed/refunded payments) do not block.
 */
const assertNoOrdersForBatch = async (batchId) => {
  const Order = mongoose.models.Order;
  if (!Order) return; // Orders module not loaded — no orders can exist.

  const order = await Order.exists({
    batchId,
    status: { $ne: "cancelled" },
  });
  if (order) {
    throw httpError(409, "This batch has orders and cannot be deleted");
  }
};

/**
 * Cancel guard: a batch with PAID orders cannot be cancelled.
 * Paid = paymentStatus "paid" on a successfully processed order
 * (confirmed/dispatched/delivered) — the same definition the operator
 * sales statistics use. Such orders must be resolved through the
 * refund flow (refund_pending/refunded) first; cancelling over them
 * would silently strand paid money. Unpaid orders never block.
 */
const assertNoPaidOrdersForBatch = async (batchId) => {
  const Order = mongoose.models.Order;
  if (!Order) return; // Orders module not loaded — no orders can exist.

  const paidOrder = await Order.exists({
    batchId,
    paymentStatus: "paid",
    status: { $in: ["confirmed", "dispatched", "delivered"] },
  });
  if (paidOrder) {
    throw httpError(
      409,
      "This batch has paid orders and cannot be cancelled. Paid orders must be refunded first."
    );
  }
};

/** Delete own batch, only when no orders reference it. */
export const deleteBatch = async (id, operator) => {
  await getOwnedBatchOrThrow(id, operator.id);
  await assertNoOrdersForBatch(id);
  await Batch.findByIdAndDelete(id);
  return { id };
};

/**
 * FUTURE ORDERS/PAYMENTS INTEGRATION — atomic inventory decrease.
 * Decreases availableKg by `quantityKg` in ONE atomic update that only
 * succeeds when the batch is open and has enough stock. Returns the
 * updated batch, or null when stock is insufficient / batch not open /
 * not found — the caller (order placement, after payment validation)
 * decides how to report that. Never replace this with
 * read-then-subtract-then-save, which can oversell under concurrency.
 */
export const decreaseAvailableKg = async (batchId, quantityKg) => {
  if (!Number.isInteger(quantityKg) || quantityKg <= 0) {
    throw httpError(400, "Quantity must be a positive whole number");
  }

  return Batch.findOneAndUpdate(
    { _id: batchId, status: "open", availableKg: { $gte: quantityKg } },
    { $inc: { availableKg: -quantityKg } },
    { returnDocument: "after", lean: true }
  );
};
