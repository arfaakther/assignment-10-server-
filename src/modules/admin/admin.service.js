import mongoose from "mongoose";
import Batch from "../batches/batch.model.js";
import Order from "../orders/order.model.js";
import Payment from "../payments/payment.model.js";
import OperatorReview from "./admin.review.model.js";

/**
 * Admin business logic. Every function here is only reachable behind
 * verifyJwt + requireRole("admin") (see admin.routes.js).
 *
 * Users live in the Better Auth `user` collection. It is accessed
 * through the raw driver collection (like auth.middleware.js does)
 * with a strict field whitelist projection, so password hashes and
 * auth internals (which live in other collections anyway) can never
 * be returned by these endpoints.
 *
 * Operator verification model: `user.isVerified` (boolean) remains
 * the source of truth for "approved" — requireVerifiedOperator
 * checks exactly that. OperatorReview only adds the rejected state,
 * the reason, and the reviewer audit trail.
 */

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactCI = (value) => ({ $regex: `^${escapeRegExp(value)}$`, $options: "i" });

const usersCollection = () => mongoose.connection.db.collection("user");

// Whitelist of user fields the Admin API may ever return.
const USER_PROJECTION = {
  _id: 1,
  name: 1,
  email: 1,
  image: 1,
  emailVerified: 1,
  role: 1,
  phone: 1,
  district: 1,
  address: 1,
  farmName: 1,
  isVerified: 1,
  createdAt: 1,
  updatedAt: 1,
};

const findUserById = async (id) => {
  const collection = usersCollection();
  if (mongoose.Types.ObjectId.isValid(id)) {
    const byObjectId = await collection.findOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { projection: USER_PROJECTION }
    );
    if (byObjectId) return byObjectId;
  }
  return collection.findOne({ _id: id }, { projection: USER_PROJECTION });
};

// Derived verification status for display (operators only):
// approved is stored as user.isVerified === true; rejected comes
// from the review record; everything else is still pending.
const deriveVerificationStatus = (user, review) => {
  if (user.role !== "operator") return null;
  if (user.isVerified === true) return "verified";
  if (review?.status === "rejected") return "rejected";
  return "pending";
};

const serializeUser = (user, review) => ({
  ...user,
  _id: String(user._id),
  verificationStatus: deriveVerificationStatus(user, review),
  reviewReason: review?.status === "rejected" ? review.reason ?? "" : null,
  reviewedAt: review?.reviewedAt ?? null,
});

// Attach review info (for operators on the page) and normalize ids.
const attachReviews = async (users) => {
  const operatorIds = users
    .filter((user) => user.role === "operator")
    .map((user) => user._id);
  if (operatorIds.length === 0) {
    return users.map((user) => serializeUser(user, null));
  }

  const reviews = await OperatorReview.find({
    operatorId: { $in: operatorIds },
  }).lean();
  const byOperatorId = new Map(
    reviews.map((review) => [String(review.operatorId), review])
  );
  return users.map((user) =>
    serializeUser(user, byOperatorId.get(String(user._id)) ?? null)
  );
};

const paginatedUsers = async (filter, { page, limit }) => {
  const collection = usersCollection();
  const total = await collection.countDocuments(filter);
  const users = await collection
    .find(filter, { projection: USER_PROJECTION })
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .toArray();

  return {
    users: await attachReviews(users),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
};

// ---------------------------------------------------------------------------
// Valid revenue (shared by the stats card, the chart, and transactions)
// ---------------------------------------------------------------------------
//
// Revenue definition — the same one the operator sales statistics use,
// expressed over Payment records instead of orders:
// - Only VALID payment attempts count (INITIATED/FAILED/CANCELLED never do).
// - Exactly ONE valid attempt per order: attempts are deduped by orderId
//   (earliest VALID wins), so a superseded attempt that was genuinely
//   paid at the gateway can never double-count an order settled by a
//   retry. (Plainly summing VALID records would double-count there.)
// - The joined order must still be a successful paid order
//   (paymentStatus "paid" + status confirmed/dispatched/delivered).
//   This excludes VALID records whose money is being returned
//   (order moved to refund_pending/refunded) — those records stay
//   VALID forever by design, so they must never be summed directly.
// - Amounts are the Payment record's captured amount (snapshot of the
//   order total at initiation), never summed from frontend input.
const SUCCESSFUL_ORDER_STATUSES = ["confirmed", "dispatched", "delivered"];
const roundMoney = (amount) => Math.round((amount || 0) * 100) / 100;

const dedupedValidPaymentsPipeline = () => [
  { $match: { status: "VALID" } },
  { $sort: { createdAt: 1 } },
  {
    $group: {
      _id: "$orderId",
      amount: { $first: "$amount" },
      batchId: { $first: "$batchId" },
      createdAt: { $first: "$createdAt" },
    },
  },
  {
    $lookup: {
      from: "orders",
      localField: "_id",
      foreignField: "_id",
      as: "order",
    },
  },
  { $unwind: "$order" },
  {
    $match: {
      "order.paymentStatus": "paid",
      "order.status": { $in: SUCCESSFUL_ORDER_STATUSES },
    },
  },
];

export const getTotalValidRevenue = async () => {
  const [result] = await Payment.aggregate([
    ...dedupedValidPaymentsPipeline(),
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);
  return roundMoney(result?.total ?? 0);
};

// Revenue grouped by the batch's crop category snapshot. Categories
// with no valid revenue simply do not appear (nothing is fabricated);
// a paid order whose batch no longer resolves falls into an explicit
// "Uncategorized" bucket rather than vanishing from the totals.
export const getRevenueByCategory = async () => {
  const rows = await Payment.aggregate([
    ...dedupedValidPaymentsPipeline(),
    {
      $lookup: {
        from: "batches",
        localField: "order.batchId",
        foreignField: "_id",
        as: "batch",
      },
    },
    {
      $addFields: {
        category: { $arrayElemAt: ["$batch.category", 0] },
      },
    },
    {
      $group: {
        _id: { $ifNull: ["$category", "Uncategorized"] },
        revenue: { $sum: "$amount" },
        orderCount: { $sum: 1 },
      },
    },
    { $sort: { revenue: -1 } },
    {
      $project: {
        _id: 0,
        category: "$_id",
        revenue: 1,
        orderCount: 1,
      },
    },
  ]);

  return rows.map((row) => ({
    category: row.category,
    revenue: roundMoney(row.revenue),
    orderCount: row.orderCount,
  }));
};

// ---------------------------------------------------------------------------
// Dashboard statistics
// ---------------------------------------------------------------------------

export const getAdminStats = async () => {
  const collection = usersCollection();
  const rejectedReviews = await OperatorReview.find({ status: "rejected" })
    .select("operatorId")
    .lean();
  const rejectedIds = rejectedReviews.map((review) => review.operatorId);

  const [
    totalUsers,
    totalBuyers,
    totalOperators,
    verifiedOperators,
    pendingOperators,
    rejectedOperators,
    totalBatches,
    openBatches,
    totalOrders,
    pendingPayments,
    completedOrders,
    totalRevenue,
    recentUsersRaw,
  ] = await Promise.all([
    collection.countDocuments({}),
    collection.countDocuments({ role: "user" }),
    collection.countDocuments({ role: "operator" }),
    collection.countDocuments({ role: "operator", isVerified: true }),
    collection.countDocuments({
      role: "operator",
      isVerified: { $ne: true },
      _id: { $nin: rejectedIds },
    }),
    collection.countDocuments({ role: "operator", _id: { $in: rejectedIds } }),
    Batch.countDocuments({}),
    Batch.countDocuments({ status: "open" }),
    Order.countDocuments({}),
    Order.countDocuments({ paymentStatus: "unpaid" }),
    // "Completed" = fully delivered orders.
    Order.countDocuments({ status: "delivered" }),
    // Valid revenue: deduped VALID payments on successful paid orders.
    getTotalValidRevenue(),
    collection
      .find({}, { projection: USER_PROJECTION })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray(),
  ]);

  return {
    totalUsers,
    totalBuyers,
    totalOperators,
    verifiedOperators,
    pendingOperators,
    rejectedOperators,
    totalBatches,
    openBatches,
    totalOrders,
    pendingPayments,
    completedOrders,
    totalRevenue,
    recentUsers: await attachReviews(recentUsersRaw),
  };
};

// ---------------------------------------------------------------------------
// User management (read-only — no role edits or destructive actions)
// ---------------------------------------------------------------------------

export const listUsers = async (query) => {
  const filter = {
    ...(query.role ? { role: query.role } : {}),
    ...(query.search
      ? {
          $or: [
            { name: { $regex: escapeRegExp(query.search), $options: "i" } },
            { email: { $regex: escapeRegExp(query.search), $options: "i" } },
          ],
        }
      : {}),
  };
  return paginatedUsers(filter, query);
};

export const getUserById = async (id) => {
  const user = await findUserById(id);
  if (!user) throw httpError(404, "User not found");
  const [serialized] = await attachReviews([user]);
  return serialized;
};

// ---------------------------------------------------------------------------
// Operator management and verification
// ---------------------------------------------------------------------------

const rejectedOperatorIds = async () => {
  const reviews = await OperatorReview.find({ status: "rejected" })
    .select("operatorId")
    .lean();
  return reviews.map((review) => review.operatorId);
};

export const listOperators = async (query) => {
  const base = { role: "operator" };
  let filter = base;

  if (query.verification === "verified") {
    filter = { ...base, isVerified: true };
  } else if (query.verification === "rejected") {
    filter = {
      ...base,
      isVerified: { $ne: true },
      _id: { $in: await rejectedOperatorIds() },
    };
  } else if (query.verification === "pending") {
    filter = {
      ...base,
      isVerified: { $ne: true },
      _id: { $nin: await rejectedOperatorIds() },
    };
  }

  return paginatedUsers(filter, query);
};

export const getOperatorById = async (id) => {
  const user = await findUserById(id);
  if (!user || user.role !== "operator") {
    throw httpError(404, "Operator not found");
  }
  const [serialized] = await attachReviews([user]);
  return serialized;
};

export const setOperatorVerification = async (id, status, reason, adminUser) => {
  // An admin can never change their own account through this endpoint.
  if (String(adminUser.id) === String(id)) {
    throw httpError(400, "You cannot change your own account verification");
  }

  const user = await findUserById(id);
  if (!user) throw httpError(404, "Operator not found");
  if (user.role !== "operator") {
    throw httpError(400, "User is not an operator");
  }

  const approved = status === "approved";

  // Unverifying only makes sense for a currently verified operator;
  // pending/rejected operators are already unverified.
  if (status === "unverified" && user.isVerified !== true) {
    throw httpError(409, "This operator is not currently verified");
  }

  // 1) The middleware source of truth: user.isVerified. This is the
  //    ONLY field changed — the account role is never touched, and no
  //    batches, orders, or payments are modified. An unverified
  //    operator simply fails requireVerifiedOperator (fresh DB lookup)
  //    for publishing/managing batches until an admin approves again;
  //    their existing batches stay exactly as they are.
  await usersCollection().updateOne(
    { _id: user._id },
    { $set: { isVerified: approved } }
  );

  // 2) The audit trail: status, reason, reviewer, timestamp.
  await OperatorReview.findOneAndUpdate(
    { operatorId: user._id },
    {
      status,
      reason: status === "rejected" ? reason.trim() : "",
      reviewedBy: adminUser.id,
      reviewedAt: new Date(),
    },
    { upsert: true, returnDocument: "after", lean: true }
  );

  return getOperatorById(id);
};

// ---------------------------------------------------------------------------
// Harvest batch and order management (read-only listings)
// ---------------------------------------------------------------------------

const paginateModelQuery = async (modelQuery, countQuery, { page, limit }) => {
  const total = await countQuery;
  const data = await modelQuery;
  return {
    data,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
};

export const listAdminBatches = async (query) => {
  const filter = {
    ...(query.search
      ? {
          $or: [
            { title: { $regex: escapeRegExp(query.search), $options: "i" } },
            { cropName: { $regex: escapeRegExp(query.search), $options: "i" } },
          ],
        }
      : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.district ? { district: exactCI(query.district) } : {}),
  };

  return paginateModelQuery(
    Batch.find(filter)
      .select("-operatorEmail")
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    Batch.countDocuments(filter),
    query
  );
};

export const listAdminOrders = async (query) => {
  const filter = {
    ...(query.search
      ? {
          $or: [
            { buyerName: { $regex: escapeRegExp(query.search), $options: "i" } },
            { batchTitle: { $regex: escapeRegExp(query.search), $options: "i" } },
            { cropName: { $regex: escapeRegExp(query.search), $options: "i" } },
          ],
        }
      : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
  };

  // Never expose the gateway transaction id (or buyer email) in listings.
  return paginateModelQuery(
    Order.find(filter)
      .select("-tranId -buyerEmail")
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    Order.countDocuments(filter),
    query
  );
};

// ---------------------------------------------------------------------------
// Payment transactions (actual Payment attempt records, admin-only)
// ---------------------------------------------------------------------------
//
// One row per Payment record (every gateway attempt, including failed
// and superseded ones) — deliberately NOT one row per order. Buyer /
// operator / batch display fields come from the joined order snapshots;
// the projection is a strict whitelist, so gateway internals (valId,
// bankTranId, credentials) can never be returned here.
export const listAdminTransactions = async (query) => {
  const filter = {
    ...(query.status ? { status: query.status } : {}),
  };

  const [result] = await Payment.aggregate([
    { $match: filter },
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        data: [
          { $skip: (query.page - 1) * query.limit },
          { $limit: query.limit },
          {
            $lookup: {
              from: "orders",
              localField: "orderId",
              foreignField: "_id",
              as: "order",
            },
          },
          {
            $addFields: {
              orderDoc: { $arrayElemAt: ["$order", 0] },
            },
          },
          {
            $project: {
              _id: 1,
              tranId: 1,
              amount: 1,
              currency: 1,
              status: 1,
              cardType: 1,
              cropName: 1,
              buyerEmail: 1,
              operatorEmail: 1,
              createdAt: 1,
              updatedAt: 1,
              buyerName: { $ifNull: ["$orderDoc.buyerName", ""] },
              operatorName: { $ifNull: ["$orderDoc.operatorName", ""] },
              batchTitle: { $ifNull: ["$orderDoc.batchTitle", ""] },
              orderCropName: { $ifNull: ["$orderDoc.cropName", ""] },
              orderStatus: { $ifNull: ["$orderDoc.status", ""] },
              orderPaymentStatus: { $ifNull: ["$orderDoc.paymentStatus", ""] },
            },
          },
        ],
        totalCount: [{ $count: "count" }],
      },
    },
  ]);

  const total = result.totalCount[0]?.count ?? 0;
  const totalValidRevenue = await getTotalValidRevenue();

  return {
    transactions: result.data,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit) || 0,
    },
    totalValidRevenue,
  };
};
