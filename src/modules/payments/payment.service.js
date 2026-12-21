import crypto from "node:crypto";
import Order from "../orders/order.model.js";
import Payment from "./payment.model.js";
import { decreaseAvailableKg } from "../batches/batch.service.js";
import { env } from "../../config/env.js";

/**
 * Payment business logic (SSLCommerz, sandbox by default).
 *
 * Trust model:
 * - Initiation is buyer-authenticated (route middleware) and reads the
 *   amount from the saved order — never from the client.
 * - Browser/IPN callbacks are public (SSLCommerz must reach them) but
 *   their payloads are NEVER trusted: a success is only believed after
 *   the official Validation API confirms it server-to-server.
 *
 * Idempotency / concurrency (success redirect and IPN can race, and
 * either can be delivered repeatedly):
 * 1. Payment records are upserted by unique tranId — one record per
 *    transaction, ever.
 * 2. The order is claimed with ONE atomic update
 *    (pending_payment + matching tranId -> confirmed/paid). Only the
 *    winner of that claim deducts inventory, exactly once. Losers and
 *    repeats see the already-processed order and deduct nothing.
 * 3. If the winner cannot deduct (sold out / batch closed), the valid
 *    Payment record is preserved and the order moves, again atomically,
 *    to cancelled + refund_pending. No second deduction is attempted.
 */

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const roundMoney = (amount) => Math.round(amount * 100) / 100;

// Length-capped fields for the gateway (its limits are strict).
const truncate = (value, max) => String(value ?? "").slice(0, max);

const gatewayBaseUrl = () =>
  env.SSLCOMMERZ_IS_LIVE
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";

const hasStoreCredentials = () =>
  Boolean(env.SSLCOMMERZ_STORE_ID && env.SSLCOMMERZ_STORE_PASSWORD);

const assertConfigured = () => {
  const missing =
    !hasStoreCredentials() ||
    !env.SSLCOMMERZ_SUCCESS_URL ||
    !env.SSLCOMMERZ_FAIL_URL ||
    !env.SSLCOMMERZ_CANCEL_URL;
  if (missing) {
    // Clear configuration error — never leak which secret is missing.
    throw httpError(
      503,
      "Payment gateway is not configured on the server"
    );
  }
};

const fetchJson = async (url, options = {}) => {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw httpError(502, "Payment gateway is unavailable");
  }
  try {
    return await response.json();
  } catch {
    throw httpError(502, "Payment gateway returned an invalid response");
  }
};

const generateTranId = () =>
  `TXN${Date.now().toString(36).toUpperCase()}${crypto
    .randomBytes(6)
    .toString("hex")
    .toUpperCase()}`.slice(0, 30);

// ---------------------------------------------------------------------------
// Initiation
// ---------------------------------------------------------------------------

export const initiatePayment = async (orderId, buyer) => {
  assertConfigured();

  const order = await Order.findById(orderId).lean();
  if (!order) {
    throw httpError(404, "Order not found");
  }
  if (String(order.buyerId) !== String(buyer.id)) {
    throw httpError(403, "You can only pay for your own orders");
  }
  if (order.status !== "pending_payment") {
    throw httpError(409, "This order is not awaiting payment");
  }
  if (!["unpaid", "failed"].includes(order.paymentStatus)) {
    throw httpError(409, "This order cannot be paid now");
  }

  // Atomically claim this order for ONE payment attempt. If two
  // initiations race, only one stores its tranId; the other gets 409
  // instead of creating a conflicting gateway session.
  //
  // Retry trap fixed here: if a previous attempt was ABANDONED (buyer
  // closed the gateway tab — no fail/cancel callback ever arrives to
  // release the claim), the stored tranId would otherwise block every
  // retry forever. So a claim older than CLAIM_TTL_MS may be taken
  // over atomically (guarded by the exact stale tranId value): only
  // one takeover can win, and callbacks for the superseded tranId no
  // longer match the order, so they are safely rejected downstream.
  // The claim's age is measured from the order's updatedAt, which the
  // claim update itself refreshes.
  const CLAIM_TTL_MS = 15 * 60 * 1000;
  const tranId = generateTranId();
  const claimFilter = {
    _id: order._id,
    status: "pending_payment",
    paymentStatus: { $in: ["unpaid", "failed"] },
  };

  let claimed = null;
  if (!order.tranId) {
    claimed = await Order.findOneAndUpdate(
      { ...claimFilter, tranId: { $exists: false } },
      { $set: { tranId, paymentStatus: "unpaid" } },
      { returnDocument: "after", lean: true }
    );
  } else if (Date.now() - new Date(order.updatedAt).getTime() >= CLAIM_TTL_MS) {
    claimed = await Order.findOneAndUpdate(
      { ...claimFilter, tranId: order.tranId },
      { $set: { tranId, paymentStatus: "unpaid" } },
      { returnDocument: "after", lean: true }
    );
  }

  if (!claimed) {
    const current = await Order.findById(orderId).lean();
    if (current?.tranId) {
      throw httpError(
        409,
        "A payment attempt is already in progress for this order"
      );
    }
    throw httpError(409, "This order is not awaiting payment");
  }

  const releaseClaim = async () => {
    await Order.findOneAndUpdate(
      { _id: order._id, tranId },
      { $unset: { tranId: 1 } }
    ).catch(() => {});
  };

  try {
    const params = new URLSearchParams({
      store_id: env.SSLCOMMERZ_STORE_ID,
      store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
      total_amount: claimed.totalAmount.toFixed(2),
      currency: "BDT",
      tran_id: tranId,
      product_category: truncate(claimed.cropName || "Agricultural Produce", 50),
      // Required by the v4 API (verified against sandbox: without these
      // two fields initiation fails with "product name/profile required").
      product_name: truncate(claimed.cropName || "Agricultural Produce", 50),
      product_profile: "physical-goods",
      success_url: env.SSLCOMMERZ_SUCCESS_URL,
      fail_url: env.SSLCOMMERZ_FAIL_URL,
      cancel_url: env.SSLCOMMERZ_CANCEL_URL,
      cus_name: truncate(claimed.buyerName, 50),
      cus_email: truncate(claimed.buyerEmail, 50),
      cus_add1: truncate(claimed.deliveryAddress, 50),
      cus_city: truncate(claimed.district, 50),
      cus_postcode: "1000",
      cus_country: "Bangladesh",
      cus_phone: truncate(claimed.buyerPhone, 20),
      shipping_method: "NO",
      num_of_item: "1",
      weight_of_items: String(claimed.quantityKg),
      ship_name: truncate(claimed.buyerName, 50),
      ship_add1: truncate(claimed.deliveryAddress, 50),
      ship_city: truncate(claimed.district, 50),
      ship_postcode: "1000",
      ship_country: "Bangladesh",
      value_a: String(claimed._id),
    });
    if (env.SSLCOMMERZ_IPN_URL) params.set("ipn_url", env.SSLCOMMERZ_IPN_URL);

    const gatewayResponse = await fetchJson(
      `${gatewayBaseUrl()}/gwprocess/v4/api.php`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      }
    );

    if (
      gatewayResponse.status !== "SUCCESS" ||
      !gatewayResponse.GatewayPageURL
    ) {
      await releaseClaim();
      throw httpError(502, "Payment gateway is unavailable");
    }

    return {
      orderId: String(claimed._id),
      tranId,
      amount: claimed.totalAmount,
      currency: "BDT",
      gatewayUrl: gatewayResponse.GatewayPageURL,
    };
  } catch (error) {
    if (error.statusCode === 502) throw error;
    await releaseClaim();
    throw httpError(502, "Payment gateway is unavailable");
  }
};

// ---------------------------------------------------------------------------
// Server-side validation via the official Validation API
// ---------------------------------------------------------------------------

export const validateTransaction = async (valId) => {
  if (!hasStoreCredentials()) {
    throw httpError(503, "Payment gateway is not configured on the server");
  }

  const query = new URLSearchParams({
    val_id: String(valId),
    store_id: env.SSLCOMMERZ_STORE_ID,
    store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
    format: "json",
  });

  return fetchJson(
    `${gatewayBaseUrl()}/validator/api/validationserverAPI.php?${query}`
  );
};

// ---------------------------------------------------------------------------
// Processing a gateway-confirmed transaction
// ---------------------------------------------------------------------------

const paymentFieldsFromOrder = (order, overrides = {}) => ({
  orderId: order._id,
  batchId: order.batchId,
  tranId: order.tranId,
  valId: "",
  amount: order.totalAmount,
  currency: "BDT",
  cardType: "",
  buyerEmail: order.buyerEmail,
  operatorEmail: order.operatorEmail,
  cropName: order.cropName,
  ...overrides,
});

// Insert-if-absent by unique tranId. Concurrent upserts can race on the
// unique index (one may throw duplicate-key) — then just re-read.
const upsertPaymentRecord = async (fields) => {
  try {
    return await Payment.findOneAndUpdate(
      { tranId: fields.tranId },
      { $setOnInsert: fields },
      { upsert: true, setDefaultsOnInsert: true, returnDocument: "after", lean: true }
    );
  } catch (error) {
    if (error?.code === 11000) {
      return Payment.findOne({ tranId: fields.tranId }).lean();
    }
    throw error;
  }
};

/**
 * Process a transaction the Validation API has reported on.
 * Production callers must pass a fresh gateway response (see
 * handleSuccessCallback); this function itself re-checks every field
 * against our order, so a mismatched/tampered payload changes nothing.
 */
export const processValidatedPayment = async (tranId, validation) => {
  const validationFailed = () =>
    httpError(400, "Payment validation failed");

  if (!validation || typeof validation !== "object") throw validationFailed();

  // VALID = first successful validation, VALIDATED = repeat call for an
  // already-valid transaction. Both mean the gateway confirms payment.
  const gatewayStatus = String(validation.status || "").toUpperCase();
  if (gatewayStatus !== "VALID" && gatewayStatus !== "VALIDATED") {
    throw validationFailed();
  }
  if (String(validation.tran_id || "") !== String(tranId)) {
    throw validationFailed();
  }
  // SSLCommerz guidance: risk_level 1 means hold for manual verification.
  if (String(validation.risk_level ?? "0") === "1") {
    throw httpError(409, "Payment requires additional verification");
  }

  const order = await Order.findOne({ tranId }).lean();
  if (!order) throw validationFailed();

  const validatedAmount = roundMoney(parseFloat(validation.amount));
  if (Number.isNaN(validatedAmount) || validatedAmount !== order.totalAmount) {
    throw validationFailed();
  }
  if (String(validation.currency || "").toUpperCase() !== "BDT") {
    throw validationFailed();
  }
  if (
    validation.currency_type &&
    String(validation.currency_type).toUpperCase() !== "BDT"
  ) {
    throw validationFailed();
  }

  // 1) Preserve the VALID payment record (unique tranId = no duplicates).
  const payment = await upsertPaymentRecord(
    paymentFieldsFromOrder(order, {
      status: "VALID",
      valId: String(validation.val_id || ""),
      cardType: String(validation.card_type || ""),
    })
  );
  if (!payment || payment.status !== "VALID") {
    // This tranId was already recorded with a different outcome.
    throw httpError(409, "Transaction already recorded with a different outcome");
  }

  // 2) Atomically claim the order. Exactly one caller wins this update;
  //    only the winner may deduct inventory.
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, tranId, status: "pending_payment" },
    { $set: { status: "confirmed", paymentStatus: "paid" } },
    { returnDocument: "after", lean: true }
  );

  if (!claimed) {
    const current = await Order.findById(order._id).lean();
    const alreadyProcessed =
      current &&
      current.tranId === tranId &&
      (current.paymentStatus === "paid" ||
        current.paymentStatus === "refund_pending");
    if (alreadyProcessed) {
      return { outcome: "already_processed", order: current, payment };
    }
    throw httpError(409, "Order cannot be processed for this transaction");
  }

  // 3) Winner only: deduct stock atomically (never twice).
  const deducted = await decreaseAvailableKg(order.batchId, order.quantityKg);
  if (deducted) {
    return { outcome: "confirmed", order: claimed, payment };
  }

  // Paid, but stock can no longer be fulfilled: keep the VALID payment,
  // cancel the order for refund. No further deduction is attempted.
  const refunding = await Order.findOneAndUpdate(
    { _id: order._id, tranId, status: "confirmed", paymentStatus: "paid" },
    { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
    { returnDocument: "after", lean: true }
  );
  return { outcome: "refund_pending", order: refunding || claimed, payment };
};

/** Success redirect / IPN path: always re-validate with the gateway first. */
export const handleSuccessCallback = async ({ tran_id, val_id }) => {
  const validation = await validateTransaction(val_id);
  return processValidatedPayment(tran_id, validation);
};

// ---------------------------------------------------------------------------
// Failed / cancelled callbacks
// ---------------------------------------------------------------------------

export const handleFailedPayment = async (
  { tran_id, val_id = "", card_type = "" },
  outcomeStatus
) => {
  const existing = await Payment.findOne({ tranId: tran_id }).lean();

  // Never overwrite a VALID payment with a later fail/cancel.
  if (existing?.status === "VALID") {
    return { outcome: "already_valid", payment: existing };
  }
  if (existing) {
    return { outcome: "already_recorded", payment: existing };
  }

  const order = await Order.findOne({ tranId: tran_id }).lean();
  if (!order) {
    throw httpError(400, "Unknown transaction");
  }

  const payment = await upsertPaymentRecord(
    paymentFieldsFromOrder(order, {
      status: outcomeStatus,
      valId: String(val_id || ""),
      cardType: String(card_type || ""),
    })
  );
  if (payment?.status === "VALID") {
    return { outcome: "already_valid", payment };
  }

  // Mark the order failed and free the tranId claim so the buyer can
  // retry with a fresh transaction. Guarded to still-pending orders:
  // an order that meanwhile got paid is never touched. Inventory is
  // never changed by failures (stock was never deducted).
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, tranId: tran_id, status: "pending_payment" },
    { $set: { paymentStatus: "failed" }, $unset: { tranId: 1 } },
    { returnDocument: "after", lean: true }
  );

  return { outcome: "recorded", order: updated || order, payment };
};

// ---------------------------------------------------------------------------
// Buyer payment history
// ---------------------------------------------------------------------------

/**
 * A buyer's payment history, derived from their own orders (payments
 * are looked up by the buyer's order ids — never by a client-supplied
 * email or buyer id). valId (the gateway validation id) is withheld
 * from the buyer-facing response; no credentials are ever exposed.
 */
export const listBuyerPayments = async (buyerId, query) => {
  const buyerOrders = await Order.find({ buyerId }).select("_id").lean();
  const orderIds = buyerOrders.map((o) => o._id);

  const filter = {
    orderId: { $in: orderIds },
    ...(query.status ? { status: query.status } : {}),
  };

  const total = await Payment.countDocuments(filter);
  const payments = await Payment.find(filter)
    .select("-valId")
    .sort({ createdAt: -1 })
    .skip((query.page - 1) * query.limit)
    .limit(query.limit)
    .lean();

  return {
    payments,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit) || 0,
    },
  };
};
