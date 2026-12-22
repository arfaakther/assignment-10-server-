import mongoose from "mongoose";
import Batch from "./batch.model.js";
import Crop from "../crops/crop.model.js";
import Order from "../orders/order.model.js";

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
 *
 * Inventory race safety (compare-and-swap):
 * Payment confirmation deducts stock with an atomic $inc
 * (decreaseAvailableKg) which can land BETWEEN our read above and our
 * write. Writing an absolute availableKg computed from stale reads
 * would silently overwrite that deduction and resurrect sold stock.
 * So for inventory-touching updates (totalKg change, or cancel) the
 * write filter additionally requires the EXACT totalKg/availableKg we
 * read. If a deduction (or another edit) landed first, the filter no
 * longer matches, nothing is written, and we retry from a fresh read
 * — recomputing soldKg and re-running every validation — instead of
 * clobbering. The invariant availableKg = totalKg - soldKg therefore
 * holds after every interleaving, and availableKg can never be
 * resurrected above totalKg - soldKg nor driven negative.
 */
export const updateBatch = async (id, data, operator) => {
  const MAX_ATTEMPTS = 3;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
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
    // Sold OR reserved stock is committed: totalKg may not drop below
    // either, or reservations would point at stock that no longer
    // exists. (Reserved pending orders settle or expire first.)
    const committedKg = soldKg + (batch.reservedKg ?? 0);
    const effectiveTotalKg = updates.totalKg ?? batch.totalKg;
    const effectiveMinOrderKg = updates.minOrderKg ?? batch.minOrderKg;

    if (updates.totalKg !== undefined && updates.totalKg < committedKg) {
      throw httpError(
        400,
        `Total quantity cannot be less than the quantity already sold or reserved (${committedKg} kg)`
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

    // Inventory-touching writes must match the exact inventory state we
    // read (compare-and-swap). Pure field/status writes don't touch
    // availableKg, so a concurrent $inc deduction cannot be lost there.
    const touchesInventory =
      updates.totalKg !== undefined || requestedStatus === "cancelled";

    const updated = await Batch.findOneAndUpdate(
      {
        _id: id,
        operatorId: batch.operatorId,
        // Guard on the status we read: field edits require "open" (already
        // checked above), pure transitions must not race a concurrent
        // status change (e.g. a payment confirming in between).
        status: batch.status,
        ...(touchesInventory
          ? { totalKg: batch.totalKg, availableKg: batch.availableKg }
          : {}),
      },
      { $set: updates },
      { returnDocument: "after", runValidators: true, lean: true }
    );

    if (updated) return updated;

    // Lost a race: something changed between our read and write
    // (inventory deduction, another edit, status change, or deletion).
    const current = await Batch.findById(id).lean();
    if (!current) throw httpError(404, "Batch not found");
    if (String(current.operatorId) !== String(operator.id)) {
      throw httpError(403, "You can only manage your own batches");
    }
    if (attempt === MAX_ATTEMPTS) {
      throw httpError(
        409,
        "Batch changed while updating (inventory or status). Refresh and try again."
      );
    }
    // Otherwise loop: re-read fresh values and re-validate from scratch.
  }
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
export const decreaseAvailableKg = async (batchId, quantityKg, session = null) => {
  if (!Number.isInteger(quantityKg) || quantityKg <= 0) {
    throw httpError(400, "Quantity must be a positive whole number");
  }

  // Optional session lets the Payments module run this deduction inside
  // a transaction together with its order marker update, so the two
  // either both persist or neither does (crash-safe, exactly once).
  return Batch.findOneAndUpdate(
    { _id: batchId, status: "open", availableKg: { $gte: quantityKg } },
    { $inc: { availableKg: -quantityKg } },
    { returnDocument: "after", lean: true, ...(session ? { session } : {}) }
  );
};

// ---------------------------------------------------------------------------
// Stock reservations (H2)
// ---------------------------------------------------------------------------
//
// availableKg keeps its original meaning (physically unsold =
// totalKg - soldKg). reservedKg is the quantity held by
// pending_payment orders. Stock reservable for NEW orders is
// availableKg - reservedKg, enforced atomically in reserveBatchStock.
// Settlement converts reserved -> sold (both counters down, inside the
// C2 transaction in payment.service); verified failure and expiry
// release reservedKg exactly once (guarded by the order's
// reservationStatus transition, in the same transaction as the $inc).

export const RESERVATION_TTL_MS = 30 * 60 * 1000;

/** Atomically reserve `quantityKg` if unreserved stock suffices. */
export const reserveBatchStock = async (batchId, quantityKg, session = null) => {
  if (!Number.isInteger(quantityKg) || quantityKg <= 0) {
    throw httpError(400, "Quantity must be a positive whole number");
  }

  return Batch.findOneAndUpdate(
    {
      _id: batchId,
      status: "open",
      $expr: {
        $gte: [
          { $subtract: ["$availableKg", { $ifNull: ["$reservedKg", 0] }] },
          quantityKg,
        ],
      },
    },
    { $inc: { reservedKg: quantityKg } },
    { returnDocument: "after", lean: true, ...(session ? { session } : {}) }
  );
};

const reservationAbort = (code) => {
  const error = new Error(code);
  error.code = code;
  return error;
};

/**
 * Release one order's reservation exactly once (transactional):
 * order reserved -> released AND batch reservedKg -= quantity commit
 * together, or neither does. Returns true only for the caller that
 * actually performed the release.
 */
export const releaseReservationForOrder = async (orderId) => {
  const session = await mongoose.startSession();
  let released = false;
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId)
        .session(session)
        .lean();
      if (!order || order.reservationStatus !== "reserved") return;

      const marked = await Order.findOneAndUpdate(
        { _id: orderId, reservationStatus: "reserved" },
        {
          $set: {
            reservationStatus: "released",
            reservationReleasedAt: new Date(),
          },
        },
        { session, returnDocument: "after", lean: true }
      );
      if (!marked) return; // a concurrent releaser won; nothing to do

      const unreserved = await Batch.findOneAndUpdate(
        { _id: order.batchId, reservedKg: { $gte: order.quantityKg } },
        { $inc: { reservedKg: -order.quantityKg } },
        { session, returnDocument: "after", lean: true }
      );
      if (!unreserved) throw reservationAbort("RESERVATION_INCONSISTENT");
      released = true;
    });
    return released;
  } catch (error) {
    if (error?.code === "RESERVATION_INCONSISTENT") return false;
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * (Re-)reserve stock for an existing order whose reservation is
 * "released", "none", or legacy-absent: stock reserve + order
 * transition commit in one transaction. Returns false when stock no
 * longer suffices or the order state moved on — the caller decides
 * the user-facing error (e.g. at payment initiation).
 */
export const tryReserveForOrder = async (order) => {
  const session = await mongoose.startSession();
  try {
    let reserved = false;
    await session.withTransaction(async () => {
      const stock = await reserveBatchStock(order.batchId, order.quantityKg, session);
      if (!stock) throw reservationAbort("INSUFFICIENT_STOCK");

      const now = new Date();
      const marked = await Order.findOneAndUpdate(
        {
          _id: order._id,
          $or: [
            { reservationStatus: { $in: ["released", "none"] } },
            { reservationStatus: { $exists: false } },
          ],
        },
        {
          $set: {
            reservationStatus: "reserved",
            reservedAt: now,
            reservationExpiresAt: new Date(now.getTime() + RESERVATION_TTL_MS),
          },
          $unset: { reservationReleasedAt: "" },
        },
        { session, returnDocument: "after", lean: true }
      );
      if (!marked) throw reservationAbort("RESERVATION_STATE_CHANGED");
      reserved = true;
    });
    return reserved;
  } catch (error) {
    if (
      error?.code === "INSUFFICIENT_STOCK" ||
      error?.code === "RESERVATION_STATE_CHANGED"
    ) {
      return false;
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

/** Release up to `limit` expired reservations for one batch. */
export const releaseExpiredReservationsForBatch = async (batchId, limit = 20) => {
  const expired = await Order.find({
    batchId,
    reservationStatus: "reserved",
    reservationExpiresAt: { $lt: new Date() },
  })
    .select("_id")
    .limit(limit)
    .lean();

  let released = 0;
  for (const order of expired) {
    if (await releaseReservationForOrder(order._id)) released += 1;
  }
  return released;
};
