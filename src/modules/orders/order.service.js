import mongoose from "mongoose";
import Order from "./order.model.js";
import Batch from "../batches/batch.model.js";
import {
  reserveBatchStock,
  releaseExpiredReservationsForBatch,
  RESERVATION_TTL_MS,
} from "../batches/batch.service.js";

/**
 * Order business logic. Controllers handle HTTP; database and
 * business-rule decisions live here.
 *
 * Payment/inventory rules (AGENTS.md 2, 4, 5, 6, 9):
 * - Orders are created `pending_payment` / `unpaid` — never confirmed
 *   at creation, and inventory is NOT decreased here.
 * - Prices and totals are calculated on the server from the batch.
 * - Only the future Payments module, after validating an SSLCommerz
 *   payment server-side, may confirm an order and deduct stock with
 *   the atomic Batch helper (decreaseAvailableKg). If payment was
 *   valid but that atomic deduction fails (batch sold out / closed in
 *   the meantime), the payment flow must keep the payment record and
 *   move the order to cancelled + refund_pending — never confirm it.
 */

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

// Money: avoid float artefacts like 99.98999999999999 in totals.
const roundMoney = (amount) => Math.round(amount * 100) / 100;

// Turn user input into a safe MongoDB regex (literal text, not a pattern).
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const paginatedOrders = async (filter, { page, limit }, select) => {
  const total = await Order.countDocuments(filter);
  let query = Order.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);
  if (select) query = query.select(select);
  const orders = await query.lean();

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
};

/**
 * Create a pending order for a buyer.
 * `buyer` is the server-side user record (req.user) — buyer identity
 * snapshots come from it, never from the request body.
 */
export const createOrder = async (data, buyer) => {
  const batch = await Batch.findById(data.batchId).lean();
  if (!batch) {
    throw httpError(404, "Batch not found");
  }
  if (batch.status !== "open") {
    throw httpError(
      409,
      `This batch is not open for orders (status: ${batch.status})`
    );
  }

  // Ordering closes once the harvest day has passed. Comparing by day
  // (not instant) keeps the harvest day itself orderable.
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  if (batch.harvestDate < todayStart) {
    throw httpError(409, "This batch's harvest date has already passed");
  }

  if (data.quantityKg < batch.minOrderKg) {
    throw httpError(
      400,
      `Minimum order for this batch is ${batch.minOrderKg} kg`
    );
  }
  // Fast-path availability read (the atomic reservation below is the
  // authority under concurrency): reservable stock is what is neither
  // sold nor already reserved by other pending orders.
  const reservableKg = batch.availableKg - (batch.reservedKg ?? 0);
  if (data.quantityKg > reservableKg) {
    throw httpError(409, "Requested quantity exceeds available stock");
  }

  // Server-calculated total: quantity * batch price + batch delivery fee.
  const totalAmount = roundMoney(
    data.quantityKg * batch.pricePerKg + batch.deliveryCharge
  );

  // Free expired reservations on this batch first, then reserve +
  // create the order in ONE transaction: either both the stock
  // reservation and the order persist, or neither does. Two buyers
  // racing for the last stock cannot both reserve it — the atomic
  // guard (availableKg - reservedKg >= qty) admits exactly one.
  await releaseExpiredReservationsForBatch(batch._id);

  const session = await mongoose.startSession();
  let order;
  try {
    await session.withTransaction(async () => {
      const reserved = await reserveBatchStock(
        batch._id,
        data.quantityKg,
        session
      );
      if (!reserved) {
        const error = new Error("INSUFFICIENT_STOCK");
        error.code = "INSUFFICIENT_STOCK";
        throw error;
      }

      const now = new Date();
      order = new Order({
        batchId: batch._id,
        buyerId: buyer.id,
        operatorId: batch.operatorId,
        cropName: batch.cropName,
        batchTitle: batch.title,
        batchImage: batch.image,
        operatorName: batch.operatorName,
        operatorEmail: batch.operatorEmail,
        buyerName: buyer.name,
        buyerEmail: buyer.email,
        buyerPhone: data.buyerPhone,
        deliveryAddress: data.deliveryAddress,
        district: data.district,
        quantityKg: data.quantityKg,
        pricePerKg: batch.pricePerKg,
        deliveryCharge: batch.deliveryCharge,
        totalAmount,
        status: "pending_payment",
        paymentStatus: "unpaid",
        reservationStatus: "reserved",
        reservedAt: now,
        reservationExpiresAt: new Date(now.getTime() + RESERVATION_TTL_MS),
        // Stock is deducted (reservation consumed) only after validated
        // payment, inside the C2 transaction (payment.service).
      });
      await order.save({ session });
    });
  } catch (error) {
    if (error?.code === "INSUFFICIENT_STOCK") {
      throw httpError(409, "Requested quantity exceeds available stock");
    }
    throw error;
  } finally {
    await session.endSession();
  }

  return order.toObject();
};

/**
 * The buyer's own orders (newest first, paginated), optionally filtered
 * by order/payment status and searched by order id, batch title, or
 * crop name. Always scoped to buyerId — search can never widen scope.
 */
export const listBuyerOrders = async (buyerId, query) => {
  const searchClauses = query.search
    ? [
        { batchTitle: { $regex: escapeRegExp(query.search), $options: "i" } },
        { cropName: { $regex: escapeRegExp(query.search), $options: "i" } },
        // _id equality only for well-formed 24-hex input (avoids cast errors).
        ...( /^[0-9a-fA-F]{24}$/.test(query.search) ? [{ _id: query.search }] : []),
      ]
    : [];

  const filter = {
    buyerId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
    ...(searchClauses.length ? { $or: searchClauses } : {}),
  };
  return paginatedOrders(filter, query);
};

/**
 * One order, only if it belongs to this buyer. Another buyer's order
 * returns the same 404 as a nonexistent one, so existence of other
 * people's orders is never leaked. Includes live batch availability
 * alongside the order's snapshots.
 */
export const getBuyerOrderById = async (id, buyerId) => {
  const order = await Order.findById(id).lean();
  if (!order || String(order.buyerId) !== String(buyerId)) {
    throw httpError(404, "Order not found");
  }

  const batch = await Batch.findById(order.batchId)
    .select("title cropName category image district harvestDate status availableKg totalKg pricePerKg")
    .lean();

  return {
    ...order,
    batchInfo: batch
      ? {
          id: String(batch._id),
          title: batch.title,
          cropName: batch.cropName,
          category: batch.category,
          image: batch.image,
          district: batch.district,
          harvestDate: batch.harvestDate,
          status: batch.status,
          availableKg: batch.availableKg,
          totalKg: batch.totalKg,
          pricePerKg: batch.pricePerKg,
        }
      : null,
  };
};

/**
 * Orders for batches belonging to this operator.
 * Buyer email and tranId are withheld: the operator needs name, phone,
 * address and district to fulfil delivery, not the buyer's email or
 * payment transaction id.
 */
export const listOperatorOrders = async (operatorId, query) => {
  const filter = {
    operatorId,
    ...(query.batchId ? { batchId: query.batchId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
  };
  return paginatedOrders(filter, query, "-buyerEmail -tranId");
};
