import Order from "./order.model.js";
import Batch from "../batches/batch.model.js";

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
  if (data.quantityKg > batch.availableKg) {
    throw httpError(409, "Requested quantity exceeds available stock");
  }

  // Server-calculated total: quantity * batch price + batch delivery fee.
  const totalAmount = roundMoney(
    data.quantityKg * batch.pricePerKg + batch.deliveryCharge
  );

  const order = await Order.create({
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
    // NOTE: no inventory change here. Stock is deducted later, only
    // after validated payment, via decreaseAvailableKg (batch.service).
  });

  return order.toObject();
};

/** The buyer's own orders (newest first, paginated). */
export const listBuyerOrders = async (buyerId, query) => {
  const filter = {
    buyerId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
  };
  return paginatedOrders(filter, query);
};

/** One order, only if it belongs to this buyer (404 unknown, 403 not owner). */
export const getBuyerOrderById = async (id, buyerId) => {
  const order = await Order.findById(id).lean();
  if (!order) {
    throw httpError(404, "Order not found");
  }
  if (String(order.buyerId) !== String(buyerId)) {
    throw httpError(403, "You can only access your own orders");
  }
  return order;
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
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
  };
  return paginatedOrders(filter, query, "-buyerEmail -tranId");
};
