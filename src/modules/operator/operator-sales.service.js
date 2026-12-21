import mongoose from "mongoose";
import Batch from "../batches/batch.model.js";
import Order from "../orders/order.model.js";

/**
 * Operator sales statistics (read-only).
 *
 * Calculation rules — identical on every endpoint here:
 * - A "successful paid order" is an Order belonging to the operator
 *   whose paymentStatus is exactly "paid" AND whose order status is a
 *   successfully processed one (confirmed/dispatched/delivered).
 *   The order is the authoritative record: paymentStatus "paid" is only
 *   ever set after server-side SSLCommerz validation, and is moved to
 *   "refund_pending"/"refunded" if the money is (to be) returned, so
 *   refunded amounts are reliably excluded. (Payment records, by
 *   contrast, stay VALID forever — they must NOT be summed directly.)
 * - Revenue sums each order's STORED totalAmount (the amount actually
 *   charged, incl. its delivery charge at purchase time) — never the
 *   batch's current price.
 * - Quantity sums each order's stored quantityKg.
 * - Aggregation runs over Orders (one row per order), so multiple
 *   payment attempts for one order can never double-count it.
 * - Pending (unpaid), failed, cancelled and refund-pending orders
 *   contribute nothing.
 *
 * No wallet/payout logic lives here: operators are paid directly by
 * SSLCommerz; these endpoints only REPORT the sales statistics.
 */

const SUCCESSFUL_ORDER_STATUSES = ["confirmed", "dispatched", "delivered"];

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const roundMoney = (amount) => Math.round((amount || 0) * 100) / 100;

// Aggregation pipelines need real ObjectIds (no Mongoose casting there).
const toObjectId = (id) => new mongoose.Types.ObjectId(id);

// The one paid-order filter used everywhere below.
const paidOrderMatch = (operatorId) => ({
  operatorId: toObjectId(operatorId),
  paymentStatus: "paid",
  status: { $in: SUCCESSFUL_ORDER_STATUSES },
});

/** GET /api/operator/sales/overview */
export const getSalesOverview = async (operatorId) => {
  const [salesAgg] = await Order.aggregate([
    { $match: paidOrderMatch(operatorId) },
    {
      $group: {
        _id: null,
        totalRevenue: { $sum: "$totalAmount" },
        totalQuantitySold: { $sum: "$quantityKg" },
        totalPaidOrders: { $sum: 1 },
      },
    },
  ]);

  const [totalBatches, totalActiveBatches] = await Promise.all([
    Batch.countDocuments({ operatorId }),
    Batch.countDocuments({ operatorId, status: "open" }),
  ]);

  return {
    totalRevenue: roundMoney(salesAgg?.totalRevenue ?? 0),
    totalQuantitySold: salesAgg?.totalQuantitySold ?? 0,
    totalPaidOrders: salesAgg?.totalPaidOrders ?? 0,
    totalBatches,
    totalActiveBatches,
  };
};

/**
 * GET /api/operator/sales/batches — the operator's batches with per-batch
 * paid-sales totals in a SINGLE aggregation ($facet + $lookup on orders),
 * so batches without sales still appear with zeros and there is no N+1.
 */
export const listBatchSales = async (operatorId, query) => {
  const { page, limit, search } = query;

  const [result] = await Batch.aggregate([
    {
      $match: {
        operatorId: toObjectId(operatorId),
        ...(search
          ? {
              $or: [
                { title: { $regex: escapeRegExp(search), $options: "i" } },
                { cropName: { $regex: escapeRegExp(search), $options: "i" } },
              ],
            }
          : {}),
      },
    },
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        data: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          {
            $lookup: {
              from: "orders",
              let: { batchId: "$_id" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ["$batchId", "$$batchId"] },
                        { $eq: ["$paymentStatus", "paid"] },
                        { $in: ["$status", SUCCESSFUL_ORDER_STATUSES] },
                      ],
                    },
                  },
                },
              ],
              as: "paidOrders",
            },
          },
          {
            $addFields: {
              quantitySold: { $sum: "$paidOrders.quantityKg" },
              revenue: { $sum: "$paidOrders.totalAmount" },
              paidOrdersCount: { $size: "$paidOrders" },
            },
          },
          {
            $project: {
              _id: 1,
              title: 1,
              cropName: 1,
              district: 1,
              pricePerKg: 1,
              totalKg: 1,
              availableKg: 1,
              harvestDate: 1,
              status: 1,
              createdAt: 1,
              quantitySold: 1,
              totalRevenue: { $round: ["$revenue", 2] },
              paidOrdersCount: 1,
            },
          },
          // Inclusion projections cannot also exclude fields — unset instead.
          { $unset: "paidOrders" },
        ],
        totalCount: [{ $count: "count" }],
      },
    },
  ]);

  const total = result.totalCount[0]?.count ?? 0;
  const batches = result.data.map((batch) => ({
    ...batch,
    batchId: String(batch._id),
  }));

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

/**
 * GET /api/operator/sales/batches/:batchId — one owned batch plus its
 * paid orders (paginated). Another operator's batch returns the same
 * 404 as a nonexistent one. Payment dates come from the VALID payment
 * record joined in the same aggregation (no per-order queries).
 */
export const getBatchSalesDetail = async (operatorId, batchId, query) => {
  const batch = await Batch.findOne({ _id: batchId, operatorId }).lean();
  if (!batch) {
    throw httpError(404, "Batch not found");
  }

  const paidMatch = {
    batchId: toObjectId(batchId),
    paymentStatus: "paid",
    status: { $in: SUCCESSFUL_ORDER_STATUSES },
  };

  const [totalsAgg] = await Order.aggregate([
    { $match: paidMatch },
    {
      $group: {
        _id: null,
        totalQuantitySold: { $sum: "$quantityKg" },
        totalRevenue: { $sum: "$totalAmount" },
        totalPaidOrders: { $sum: 1 },
      },
    },
  ]);

  const { page, limit } = query;
  const [paged] = await Order.aggregate([
    { $match: paidMatch },
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        data: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          {
            $lookup: {
              from: "payments",
              let: { orderId: "$_id" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ["$orderId", "$$orderId"] },
                        { $eq: ["$status", "VALID"] },
                      ],
                    },
                  },
                },
                { $sort: { createdAt: -1 } },
                { $limit: 1 },
              ],
              as: "validPayment",
            },
          },
          {
            $project: {
              _id: 1,
              batchId: 1,
              buyerName: 1,
              quantityKg: 1,
              totalAmount: 1,
              paymentStatus: 1,
              status: 1,
              createdAt: 1,
              paymentDate: { $arrayElemAt: ["$validPayment.createdAt", 0] },
            },
          },
        ],
        totalCount: [{ $count: "count" }],
      },
    },
  ]);

  const total = paged.totalCount[0]?.count ?? 0;
  const orders = paged.data.map((order) => ({
    orderId: String(order._id),
    buyerName: order.buyerName,
    quantityKg: order.quantityKg,
    amountPaid: order.totalAmount,
    paymentStatus: order.paymentStatus,
    orderStatus: order.status,
    orderDate: order.createdAt,
    paymentDate: order.paymentDate ?? null,
  }));

  return {
    batch,
    totalQuantitySold: totalsAgg?.totalQuantitySold ?? 0,
    totalRevenue: roundMoney(totalsAgg?.totalRevenue ?? 0),
    totalPaidOrders: totalsAgg?.totalPaidOrders ?? 0,
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
};
