import crypto from "node:crypto";
import mongoose from "mongoose";
import Order from "../orders/order.model.js";
import Payment from "./payment.model.js";
import Refund from "./refund.model.js";
import Batch from "../batches/batch.model.js";
import {
  decreaseAvailableKg,
  releaseReservationForOrder,
  tryReserveForOrder,
  RESERVATION_TTL_MS,
} from "../batches/batch.service.js";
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

// Our refund reference: sent to the gateway as refund_trans_id AND
// refe_id, so a re-submission after an uncertain attempt is deduped
// gateway-side instead of refunding twice. _.slice keeps <=30 chars.
const generateRefundRefId = () =>
  `REF${Date.now().toString(36).toUpperCase()}${crypto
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

  // Batch eligibility recheck (H2): never start a gateway session for
  // stock that is gone, closed, or past its harvest day. Uses the same
  // harvest-day rule as order creation (orderable through harvest day).
  const batch = await Batch.findById(order.batchId).lean();
  if (!batch) {
    throw httpError(409, "This batch is no longer available");
  }
  if (batch.status !== "open") {
    throw httpError(
      409,
      `This batch is not open for payments (status: ${batch.status})`
    );
  }
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  if (batch.harvestDate < todayStart) {
    throw httpError(409, "This batch's harvest date has already passed");
  }
  if (order.quantityKg < batch.minOrderKg) {
    throw httpError(
      400,
      `Minimum order for this batch is ${batch.minOrderKg} kg`
    );
  }

  // Reservation validity: a live reservation is extended for this
  // genuine attempt; an expired/released/absent one is re-reserved
  // atomically if stock still allows — never start a session without
  // holding the stock this payment may consume.
  const reservationStatus = order.reservationStatus ?? "none";
  if (reservationStatus === "reserved") {
    if (order.reservationExpiresAt && order.reservationExpiresAt <= new Date()) {
      await releaseReservationForOrder(order._id);
      const reReserved = await tryReserveForOrder(order);
      if (!reReserved) {
        throw httpError(
          409,
          "Your stock reservation has expired and the stock is no longer available. Please place a new order."
        );
      }
    } else {
      await Order.findOneAndUpdate(
        { _id: order._id, reservationStatus: "reserved" },
        {
          $set: {
            reservationExpiresAt: new Date(Date.now() + RESERVATION_TTL_MS),
          },
        }
      );
    }
  } else if (reservationStatus === "consumed") {
    throw httpError(409, "This order cannot be paid now");
  } else {
    const reserved = await tryReserveForOrder(order);
    if (!reserved) {
      throw httpError(
        409,
        "Insufficient stock available to reserve for this order"
      );
    }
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

  // Claim + durable attempt record commit together in ONE transaction:
  // after this, the attempt exists in `payments` (INITIATED) even if a
  // later retry takes over the order's tranId — its identity/history
  // is never erased, and a late genuine payment for it stays findable.
  const claimCondition = !order.tranId
    ? { tranId: { $exists: false } }
    : Date.now() - new Date(order.updatedAt).getTime() >= CLAIM_TTL_MS
      ? { tranId: order.tranId }
      : null;

  let claimed = null;
  if (claimCondition) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        claimed = await Order.findOneAndUpdate(
          { ...claimFilter, ...claimCondition },
          { $set: { tranId, paymentStatus: "unpaid" } },
          { session, returnDocument: "after", lean: true }
        );
        if (!claimed) return;
        await Payment.create(
          [
            paymentFieldsFromOrder(claimed, {
              tranId,
              status: "INITIATED",
            }),
          ],
          { session }
        );
      });
    } finally {
      await session.endSession();
    }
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

  // On gateway failure we only release the ORDER claim; the INITIATED
  // attempt record stays as durable history (audit/reconciliation).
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

/**
 * Transaction Query API by tran_id (official merchantTransIDvalidationAPI).
 * Used to independently verify fail/cancel outcomes and for
 * reconciliation — the only trusted source for a transaction's status
 * when no val_id validation is available. Returns the raw gateway
 * payload; throws 502/503 (handled by callers as "unverified").
 */
export const queryTransactionByTranId = async (tranId) => {
  if (!hasStoreCredentials()) {
    throw httpError(503, "Payment gateway is not configured on the server");
  }

  const query = new URLSearchParams({
    tran_id: String(tranId),
    store_id: env.SSLCOMMERZ_STORE_ID,
    store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
    format: "json",
  });

  return fetchJson(
    `${gatewayBaseUrl()}/validator/api/merchantTransIDvalidationAPI.php?${query}`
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

  // Locate the order via the durable attempt record first (covers
  // superseded attempts whose tranId the order no longer carries),
  // falling back to the order's current tranId for legacy attempts
  // initiated before attempt records existed.
  const attempt = await Payment.findOne({ tranId }).lean();
  const order = attempt
    ? await Order.findById(attempt.orderId).lean()
    : await Order.findOne({ tranId }).lean();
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
  //    INITIATED attempts transition atomically; legacy attempts with
  //    no record yet are inserted by the upsert (setOnInsert).
  let payment = await Payment.findOneAndUpdate(
    { tranId, status: "INITIATED" },
    {
      $set: {
        status: "VALID",
        valId: String(validation.val_id || ""),
        cardType: String(validation.card_type || ""),
        bankTranId: String(validation.bank_tran_id || ""),
      },
    },
    { returnDocument: "after", lean: true }
  );
  if (!payment) {
    payment = await upsertPaymentRecord(
      paymentFieldsFromOrder(order, {
        tranId,
        status: "VALID",
        valId: String(validation.val_id || ""),
        cardType: String(validation.card_type || ""),
        bankTranId: String(validation.bank_tran_id || ""),
      })
    );
  }
  // Capture bankTranId even when the record was already VALID
  // (e.g. duplicate callback) if it was missing.
  if (payment?.status === "VALID" && !payment.bankTranId && validation.bank_tran_id) {
    await Payment.updateOne(
      { _id: payment._id, bankTranId: { $in: ["", null] } },
      { $set: { bankTranId: String(validation.bank_tran_id) } }
    ).catch(() => {});
  }
  if (!payment || payment.status !== "VALID") {
    // This tranId was already recorded with a different outcome.
    throw httpError(409, "Transaction already recorded with a different outcome");
  }

  // 1b) Superseded attempt: the gateway genuinely confirms THIS older
  //     transaction was paid, but a newer attempt now owns the order.
  //     The VALID record above is the durable evidence (money taken,
  //     to be handled by the future refund flow) — but this attempt
  //     must NOT settle the order or deduct inventory again. The
  //     current attempt's claim stays exactly as it was.
  if (order.tranId !== tranId) {
    await ensureRefundCase(order, payment, "Superseded payment attempt was paid at the gateway").catch(
      (error) => console.error(`Refund case creation failed: name=${error?.name} code=${error?.code ?? "n/a"}`)
    );
    return { outcome: "superseded_paid", order, payment };
  }

  // 2) Recover or claim, then settle the inventory deduction.
  //
  // Crash-safety (C2): a callback can die between the payment record,
  // the order claim, and the inventory deduction. The durable marker
  // (order.inventoryDeducted) records whether the deduction committed:
  //   - marker === true     -> deduction definitely happened. Never again.
  //   - marker === undefined -> legacy order from before the marker
  //     existed; its payment flow already deducted at purchase time.
  //     Treat as settled — NEVER deduct historical paid orders.
  //   - marker === false    -> deduction definitely did NOT commit
  //     (it commits atomically with the marker, see deductInventoryOnce),
  //     so a duplicate callback safely recovers by deducting now.
  if (order.paymentStatus === "paid" && order.inventoryDeducted !== false) {
    return { outcome: "already_processed", order, payment };
  }
  if (order.paymentStatus === "refund_pending") {
    return { outcome: "already_processed", order, payment };
  }

  if (order.paymentStatus === "paid") {
    // Paid, but inventoryDeducted is false: an earlier attempt crashed
    // after claiming the order and before/at deduction. Recover it.
    const settled = await settleInventoryDeduction(order, payment);
    return settled.outcome === "confirmed"
      ? { ...settled, outcome: "recovered" }
      : settled;
  }

  // 3) Atomically claim the order. Exactly one caller wins this update;
  //    only the winner may deduct inventory. The claim also persists
  //    inventoryDeducted=false so any later crash is recoverable.
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, tranId, status: "pending_payment" },
    {
      $set: {
        status: "confirmed",
        paymentStatus: "paid",
        inventoryDeducted: false,
      },
    },
    { returnDocument: "after", lean: true }
  );

  if (!claimed) {
    const current = await Order.findById(order._id).lean();
    if (
      current &&
      current.tranId === tranId &&
      current.paymentStatus === "paid" &&
      current.inventoryDeducted !== false
    ) {
      return { outcome: "already_processed", order: current, payment };
    }
    if (
      current &&
      current.tranId === tranId &&
      current.paymentStatus === "paid"
    ) {
      // Lost the claim race but the winner crashed before deducting:
      // recover through the same transactional deduction.
      const settled = await settleInventoryDeduction(current, payment);
      return settled.outcome === "confirmed"
        ? { ...settled, outcome: "recovered" }
        : settled;
    }
    if (
      current &&
      current.tranId === tranId &&
      current.paymentStatus === "refund_pending"
    ) {
      return { outcome: "already_processed", order: current, payment };
    }
    throw httpError(409, "Order cannot be processed for this transaction");
  }

  return settleInventoryDeduction(claimed, payment);
};

/**
 * Deduct inventory for a claimed/paid order exactly once, durably:
 * the stock $inc and the order's inventoryDeducted marker commit in
 * ONE transaction, so a crash can never persist one without the
 * other. On retry after a crash the marker proves whether the
 * deduction already happened — $inc is never blindly re-applied.
 * Returns "deducted" | "already" | "insufficient".
 */
const deductInventoryOnce = async (order) => {
  const session = await mongoose.startSession();
  const abortWith = (code) => {
    const error = new Error(code);
    error.code = code;
    return error;
  };

  try {
    await session.withTransaction(async () => {
      // Reserved orders consume their reservation (both counters down,
      // atomically with the marker below); legacy orders without a
      // reservation use the plain availableKg deduction as before.
      const hasReservation = order.reservationStatus === "reserved";
      const deducted = hasReservation
        ? await Batch.findOneAndUpdate(
            {
              _id: order.batchId,
              status: "open",
              $expr: {
                $and: [
                  { $gte: ["$availableKg", order.quantityKg] },
                  {
                    $gte: [
                      { $ifNull: ["$reservedKg", 0] },
                      order.quantityKg,
                    ],
                  },
                ],
              },
            },
            {
              $inc: {
                availableKg: -order.quantityKg,
                reservedKg: -order.quantityKg,
              },
            },
            { session, returnDocument: "after", lean: true }
          )
        : await decreaseAvailableKg(order.batchId, order.quantityKg, session);
      if (!deducted) throw abortWith("INSUFFICIENT_STOCK");

      const marked = await Order.findOneAndUpdate(
        {
          _id: order._id,
          paymentStatus: "paid",
          inventoryDeducted: { $ne: true },
        },
        {
          $set: {
            inventoryDeducted: true,
            inventoryDeductedAt: new Date(),
            ...(hasReservation ? { reservationStatus: "consumed" } : {}),
          },
        },
        { session, returnDocument: "after", lean: true }
      );
      // A concurrent settler already deducted+marked (its commit made
      // our marker guard fail): aborting rolls our $inc back.
      if (!marked) throw abortWith("ALREADY_DEDUCTED");
    });
    return "deducted";
  } catch (error) {
    if (error?.code === "INSUFFICIENT_STOCK") return "insufficient";
    if (error?.code === "ALREADY_DEDUCTED") return "already";
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Run the transactional deduction for a paid order and map the result
 * to the standard outcomes. Insufficient stock keeps the VALID payment
 * and moves the order (atomically) to cancelled + refund_pending.
 */
const settleInventoryDeduction = async (order, payment) => {
  const result = await deductInventoryOnce(order);

  if (result === "deducted" || result === "already") {
    const fresh = await Order.findById(order._id).lean();
    return {
      outcome: result === "deducted" ? "confirmed" : "already_processed",
      order: fresh || order,
      payment,
    };
  }

  const refunding = await Order.findOneAndUpdate(
    {
      _id: order._id,
      tranId: order.tranId,
      status: "confirmed",
      paymentStatus: "paid",
    },
    { $set: { status: "cancelled", paymentStatus: "refund_pending" } },
    { returnDocument: "after", lean: true }
  );
  // No stock was deducted, so the reservation is simply freed
  // (exactly once, guarded) — the money itself stays refund_pending
  // for the future refund flow; nothing is restocked or auto-refunded.
  if (refunding) {
    await releaseReservationForOrder(order._id).catch(() => {});
    // Durable refund case for admin processing (exactly one per
    // payment attempt; reconciliation backfills if this ever fails).
    await ensureRefundCase(
      refunding,
      payment,
      "Validated payment could not be fulfilled from available stock"
    ).catch((error) =>
      console.error(`Refund case creation failed: name=${error?.name} code=${error?.code ?? "n/a"}`)
    );
  }
  return { outcome: "refund_pending", order: refunding || order, payment };
};

/** Success redirect / IPN path: always re-validate with the gateway first. */
export const handleSuccessCallback = async ({ tran_id, val_id }) => {
  const validation = await validateTransaction(val_id);
  return processValidatedPayment(tran_id, validation);
};

// ---------------------------------------------------------------------------
// Failed / cancelled callbacks
// ---------------------------------------------------------------------------

/**
 * Record a gateway-VERIFIED failure outcome. Transitions the attempt
 * record INITIATED -> FAILED/CANCELLED when present (legacy attempts
 * without a record are inserted), then — only if this tranId is still
 * the order's live claim — marks the order failed and frees the claim
 * for retry. A superseded attempt's outcome never touches the newer
 * attempt's claim. Inventory is never changed by failures.
 */
const recordFailedOutcome = async (order, tranId, outcomeStatus, valId, cardType) => {
  let payment = await Payment.findOneAndUpdate(
    { tranId, status: "INITIATED" },
    { $set: { status: outcomeStatus, valId, cardType } },
    { returnDocument: "after", lean: true }
  );
  if (!payment) {
    payment = await upsertPaymentRecord(
      paymentFieldsFromOrder(order, {
        tranId,
        status: outcomeStatus,
        valId,
        cardType,
      })
    );
  }
  if (payment?.status === "VALID") {
    return { outcome: "already_valid", payment };
  }

  const updated = await Order.findOneAndUpdate(
    { _id: order._id, tranId, status: "pending_payment" },
    { $set: { paymentStatus: "failed" }, $unset: { tranId: 1 } },
    { returnDocument: "after", lean: true }
  );

  // Verified failure on the CURRENT claim: release the stock
  // reservation exactly once (transactional guard inside). A
  // superseded attempt's outcome (updated === null) never touches
  // the newer attempt's reservation.
  if (updated) {
    await releaseReservationForOrder(order._id).catch((error) => {
      // Never fail the recorded outcome because of this; the expiry
      // sweep (reconciliation) will free the reservation later.
      console.error(
        `Reservation release failed for order ${order._id}: ${error.message}`
      );
    });
  }

  return { outcome: "recorded", order: updated || order, payment };
};

/**
 * Handle a fail/cancel callback (browser redirect or IPN).
 *
 * The callback itself is NEVER trusted: anyone holding a tranId could
 * otherwise forge a failure and clear a live claim (stranding a
 * genuine later success). So the transaction's true status is first
 * confirmed server-to-server via the Transaction Query API:
 *  - gateway says VALID   -> settle through the normal validated path
 *                            (a forged "fail" cannot block real money).
 *  - gateway says FAILED/CANCELLED (and amount/currency match the
 *    order, when reported) -> record that verified outcome.
 *  - gateway unavailable / PENDING / unknown -> NO state change at
 *    all ("unverified"); browser callers still redirect to the
 *    failed/cancelled page, IPN callers return 502 so the gateway
 *    retries later. The order claim stays intact throughout.
 * `deps` exists only as a test seam for the gateway calls.
 */
export const handleFailedPayment = async (
  { tran_id, val_id = "", card_type = "" },
  outcomeStatus,
  deps = {}
) => {
  const queryTransaction = deps.queryTransactionByTranId ?? queryTransactionByTranId;
  const validateTx = deps.validateTransaction ?? validateTransaction;

  const existing = await Payment.findOne({ tranId: tran_id }).lean();

  // Never overwrite a VALID payment with a later fail/cancel.
  if (existing?.status === "VALID") {
    return { outcome: "already_valid", payment: existing };
  }
  if (existing && existing.status !== "INITIATED") {
    return { outcome: "already_recorded", payment: existing };
  }

  const order = existing
    ? await Order.findById(existing.orderId).lean()
    : await Order.findOne({ tranId: tran_id }).lean();
  if (!order) {
    throw httpError(400, "Unknown transaction");
  }

  let gateway;
  try {
    gateway = await queryTransaction(tran_id);
  } catch {
    return { outcome: "unverified", order, payment: existing || null };
  }

  const gatewayStatus = String(gateway?.status || "").toUpperCase();

  if (gatewayStatus === "VALID" || gatewayStatus === "VALIDATED") {
    const gatewayValId = String(gateway.val_id || val_id || "");
    if (!gatewayValId) return { outcome: "unverified", order, payment: existing || null };
    try {
      const validation = await validateTx(gatewayValId);
      return await processValidatedPayment(tran_id, validation);
    } catch (error) {
      if (error?.statusCode === 502 || error?.statusCode === 503) {
        return { outcome: "unverified", order, payment: existing || null };
      }
      throw error;
    }
  }

  if (gatewayStatus !== "FAILED" && gatewayStatus !== "CANCELLED") {
    return { outcome: "unverified", order, payment: existing || null };
  }

  // Verified terminal failure — but only trust it for THIS order:
  // reported amount/currency (when present) must match the order.
  if (
    gateway.amount !== undefined &&
    roundMoney(parseFloat(gateway.amount)) !== order.totalAmount
  ) {
    return { outcome: "unverified", order, payment: existing || null };
  }
  if (gateway.currency && String(gateway.currency).toUpperCase() !== "BDT") {
    return { outcome: "unverified", order, payment: existing || null };
  }

  return recordFailedOutcome(
    order,
    tran_id,
    gatewayStatus,
    String(gateway.val_id || val_id || ""),
    String(gateway.card_type || card_type || "")
  );
};

// ---------------------------------------------------------------------------
// Reconciliation (missed browser callback / IPN recovery)
// ---------------------------------------------------------------------------

// Attempts younger than this are left alone: their callbacks are
// normally still in flight.
const RECONCILIATION_GRACE_MS = 2 * 60 * 1000;

// Single-process overlap guard (this backend runs as one process;
// a multi-instance deployment would need a DB-level lock instead).
let reconciliationRunning = false;

/**
 * Find stale INITIATED attempts (durable initiation records with no
 * callback outcome) and re-check each with SSLCommerz:
 *  - gateway VALID   -> full Validation-API check, then the SAME
 *    idempotent settlement/recovery path as a success callback
 *    (active attempt settles; superseded attempt is recorded VALID
 *    as superseded_paid without touching the order or stock).
 *  - gateway FAILED/CANCELLED -> record that verified outcome only.
 *  - PENDING / invalid / gateway unavailable -> leave the attempt
 *    untouched and retryable on a later run. Never marked paid/failed
 *    on unavailable evidence.
 * Bounded by `limit`; overlapping runs are rejected with 409.
 * Logs only counts — no tran/val ids, secrets, or gateway payloads.
 */
export const reconcilePayments = async ({ limit = 20 } = {}, deps = {}) => {
  if (reconciliationRunning) {
    throw httpError(409, "Payment reconciliation is already running");
  }
  if (!hasStoreCredentials()) {
    throw httpError(503, "Payment gateway is not configured on the server");
  }

  const queryTransaction = deps.queryTransactionByTranId ?? queryTransactionByTranId;
  const validateTx = deps.validateTransaction ?? validateTransaction;

  reconciliationRunning = true;
  const summary = {
    examined: 0,
    settled: 0,
    recovered: 0,
    supersededPaid: 0,
    failedRecorded: 0,
    skipped: 0,
    errors: 0,
    reservationsReleased: 0,
    refundCasesCreated: 0,
    results: [],
  };

  try {
    // Backfill durable refund cases for refund_pending orders that
    // entered that state before case creation existed (or whose
    // creation attempt failed). Idempotent via the unique
    // paymentTranId on Refund.
    const refundPendingOrders = await Order.find({
      paymentStatus: "refund_pending",
    })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();
    for (const pendingOrder of refundPendingOrders) {
      const validPayment = await Payment.findOne({
        orderId: pendingOrder._id,
        status: "VALID",
      })
        .sort({ createdAt: -1 })
        .lean();
      if (!validPayment) continue;
      const before = await Refund.countDocuments({ paymentTranId: validPayment.tranId });
      await ensureRefundCase(pendingOrder, validPayment, "Backfilled during reconciliation").catch(() => {});
      const after = await Refund.countDocuments({ paymentTranId: validPayment.tranId });
      if (after > before) summary.refundCasesCreated += 1;
    }
    // First free expired stock reservations (abandoned checkouts whose
    // payment window lapsed). VALID/paid orders are consumed, never
    // "reserved", so they are structurally excluded here; still-pending
    // orders past expiry release exactly once via the guarded helper.
    const expiredReservations = await Order.find({
      reservationStatus: "reserved",
      reservationExpiresAt: { $lt: new Date() },
      status: "pending_payment",
      paymentStatus: { $in: ["unpaid", "failed"] },
    })
      .select("_id")
      .limit(limit)
      .lean();
    for (const stale of expiredReservations) {
      if (await releaseReservationForOrder(stale._id)) {
        summary.reservationsReleased += 1;
      }
    }
    const candidates = await Payment.find({
      status: "INITIATED",
      createdAt: { $lt: new Date(Date.now() - RECONCILIATION_GRACE_MS) },
    })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();

    for (const attempt of candidates) {
      summary.examined += 1;
      try {
        const gateway = await queryTransaction(attempt.tranId);
        const gatewayStatus = String(gateway?.status || "").toUpperCase();

        if (gatewayStatus === "VALID" || gatewayStatus === "VALIDATED") {
          if (!gateway.val_id) {
            summary.skipped += 1;
            continue;
          }
          const validation = await validateTx(gateway.val_id);
          const result = await processValidatedPayment(attempt.tranId, validation);
          if (result.outcome === "confirmed") summary.settled += 1;
          else if (result.outcome === "recovered") summary.recovered += 1;
          else if (result.outcome === "superseded_paid") summary.supersededPaid += 1;
          else summary.skipped += 1;
          summary.results.push({
            tranId: attempt.tranId,
            orderId: String(attempt.orderId),
            outcome: result.outcome,
          });
          continue;
        }

        if (gatewayStatus === "FAILED" || gatewayStatus === "CANCELLED") {
          const order = await Order.findById(attempt.orderId).lean();
          if (!order) {
            summary.skipped += 1;
            continue;
          }
          if (
            gateway.amount !== undefined &&
            roundMoney(parseFloat(gateway.amount)) !== order.totalAmount
          ) {
            summary.skipped += 1;
            continue;
          }
          const result = await recordFailedOutcome(
            order,
            attempt.tranId,
            gatewayStatus,
            String(gateway.val_id || ""),
            String(gateway.card_type || "")
          );
          summary.failedRecorded += 1;
          summary.results.push({
            tranId: attempt.tranId,
            orderId: String(attempt.orderId),
            outcome: result.outcome,
          });
          continue;
        }

        summary.skipped += 1;
      } catch {
        // Gateway unavailable or validation rejected: leave this
        // attempt exactly as-is for a later run.
        summary.errors += 1;
      }
    }
  } finally {
    reconciliationRunning = false;
  }

  console.log(
    `Payment reconciliation: examined=${summary.examined} settled=${summary.settled} ` +
      `recovered=${summary.recovered} supersededPaid=${summary.supersededPaid} ` +
      `failedRecorded=${summary.failedRecorded} skipped=${summary.skipped} errors=${summary.errors} ` +
      `reservationsReleased=${summary.reservationsReleased} refundCasesCreated=${summary.refundCasesCreated}`
  );

  return summary;
};

// ---------------------------------------------------------------------------
// Refunds (H5)
// ---------------------------------------------------------------------------

/**
 * Create (or fetch) the single durable refund case for a VALID payment
 * attempt. Amount is the captured payment amount (full refund of that
 * attempt); unique paymentTranId makes concurrent/duplicate creation
 * return the same case. The VALID payment record is never modified
 * here beyond enriching its bankTranId when known.
 */
export const ensureRefundCase = async (order, payment, reason) => {
  if (!payment || payment.status !== "VALID") return null;
  if (!(payment.amount > 0) || payment.amount > order.totalAmount) return null;

  const fields = {
    refundRefId: generateRefundRefId(),
    orderId: order._id,
    paymentTranId: payment.tranId,
    bankTranId: payment.bankTranId || "",
    amount: payment.amount,
    currency: "BDT",
    reason,
    status: "REQUESTED",
  };

  try {
    const created = await Refund.findOneAndUpdate(
      { paymentTranId: payment.tranId },
      { $setOnInsert: fields },
      { upsert: true, setDefaultsOnInsert: true, returnDocument: "after", lean: true }
    );
    return created;
  } catch (error) {
    if (error?.code === 11000) {
      return Refund.findOne({ paymentTranId: payment.tranId }).lean();
    }
    throw error;
  }
};

// Official refund initiation (GET merchantTransIDvalidationAPI.php with
// bank_tran_id + refund_trans_id + amount/remarks). Credentials go in
// the query per the gateway's API design and are never logged.
const callGatewayRefundInitiate = async ({ bankTranId, refundTransId, amount, remarks, refeId }) => {
  const query = new URLSearchParams({
    bank_tran_id: bankTranId,
    refund_trans_id: refundTransId,
    refund_amount: Number(amount).toFixed(2),
    refund_remarks: truncate(remarks, 255),
    refe_id: String(refeId),
    store_id: env.SSLCOMMERZ_STORE_ID,
    store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
    v: "1",
    format: "json",
  });
  return fetchJson(
    `${gatewayBaseUrl()}/validator/api/merchantTransIDvalidationAPI.php?${query}`
  );
};

// Official refund status query by gateway refund reference.
const callGatewayRefundStatus = async (refundRefId) => {
  const query = new URLSearchParams({
    refund_ref_id: refundRefId,
    store_id: env.SSLCOMMERZ_STORE_ID,
    store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
    format: "json",
  });
  return fetchJson(
    `${gatewayBaseUrl()}/validator/api/merchantTransIDvalidationAPI.php?${query}`
  );
};

// Resolve (and persist) the bank transaction id for a payment attempt:
// from the stored VALID record, else from the Transaction Query API.
const resolveBankTranId = async (refund, deps) => {
  if (refund.bankTranId) return refund.bankTranId;
  const payment = await Payment.findOne({ tranId: refund.paymentTranId }).lean();
  if (payment?.bankTranId) return payment.bankTranId;

  const queryByTran = deps.queryTransactionByTranId ?? queryTransactionByTranId;
  const gateway = await queryByTran(refund.paymentTranId);
  const bankTranId = String(gateway?.bank_tran_id || "");
  if (bankTranId) {
    await Refund.updateOne({ _id: refund._id }, { $set: { bankTranId } }).catch(() => {});
    if (payment) {
      await Payment.updateOne(
        { _id: payment._id },
        { $set: { bankTranId } }
      ).catch(() => {});
    }
  }
  return bankTranId;
};

// Mark a PROCESSING refund REFUNDED (atomic single winner) and, for a
// full-amount refund of a refund_pending order, flip the order to
// refunded. Never touches orders settled by a different attempt.
const completeRefund = async (refund, gateway) => {
  const refundedAt = gateway?.refunded_on && gateway.refunded_on !== "0000-00-00 00:00:00"
    ? new Date(gateway.refunded_on)
    : new Date();

  const completed = await Refund.findOneAndUpdate(
    { _id: refund._id, status: "PROCESSING" },
    { $set: { status: "REFUNDED", refundedAt, failureReason: "" } },
    { returnDocument: "after", lean: true }
  );
  if (!completed) {
    return Refund.findById(refund._id).lean();
  }

  const payment = await Payment.findOne({ tranId: refund.paymentTranId }).lean();
  if (payment && refund.amount >= payment.amount) {
    await Order.findOneAndUpdate(
      { _id: refund.orderId, paymentStatus: "refund_pending" },
      { $set: { paymentStatus: "refunded" } }
    ).catch(() => {});
  }
  return completed;
};

// Submit (or re-submit with the SAME refund_trans_id) a refund to the
// gateway and map the response onto the refund record. Re-submission
// after an uncertain attempt is safe: the gateway dedupes by
// refund_trans_id and answers "processing" with the existing ref.
const submitRefundToGateway = async (refund, deps) => {
  const initiateRefund = deps.initiateGatewayRefund ?? callGatewayRefundInitiate;

  let bankTranId = refund.bankTranId;
  if (!bankTranId) {
    bankTranId = await resolveBankTranId(refund, deps);
  }
  if (!bankTranId) {
    const failed = await Refund.findOneAndUpdate(
      { _id: refund._id, status: "PROCESSING" },
      {
        $set: {
          status: "FAILED",
          failureReason: "Missing gateway bank transaction reference for this payment",
        },
      },
      { returnDocument: "after", lean: true }
    );
    return { outcome: "failed", refund: failed || refund };
  }

  let gateway;
  try {
    gateway = await initiateRefund({
      bankTranId,
      refundTransId: refund.refundRefId,
      amount: refund.amount,
      remarks: refund.reason,
      refeId: refund.refundRefId,
    });
  } catch {
    // Uncertain: the gateway may have received it. Stay PROCESSING;
    // a later process/reconcile re-submits with the same
    // refund_trans_id (deduped gateway-side) or queries by ref.
    return { outcome: "processing", refund };
  }

  const gatewayStatus = String(gateway?.status || "").toLowerCase();
  const gatewayRef = String(gateway?.refund_ref_id || "");

  if (gateway?.APIConnect && gateway.APIConnect !== "DONE") {
    // Auth/config-level rejection: retryable, not a final failure.
    await Refund.findOneAndUpdate(
      { _id: refund._id, status: "PROCESSING" },
      { $set: { status: "REQUESTED", failureReason: "Gateway refund request was not accepted" } }
    ).catch(() => {});
    return { outcome: "retryable", refund: await Refund.findById(refund._id).lean() };
  }

  if (gatewayStatus === "success" || gatewayStatus === "processing") {
    const updated = await Refund.findOneAndUpdate(
      { _id: refund._id, status: "PROCESSING" },
      {
        $set: {
          ...(gatewayRef ? { gatewayRefundRefId: gatewayRef } : {}),
          failureReason: "",
        },
      },
      { returnDocument: "after", lean: true }
    );
    return { outcome: "processing", refund: updated || refund };
  }

  const failed = await Refund.findOneAndUpdate(
    { _id: refund._id, status: "PROCESSING" },
    {
      $set: {
        status: "FAILED",
        failureReason: truncate(gateway?.errorReason || "Gateway refund request failed", 255),
      },
    },
    { returnDocument: "after", lean: true }
  );
  return { outcome: "failed", refund: failed || refund };
};

// Verify a PROCESSING refund against the gateway and settle its state.
// Used by both process (already-submitted refunds) and reconcile.
const syncRefundWithGateway = async (refund, deps = {}) => {
  if (refund.status === "REFUNDED") {
    return { outcome: "already_refunded", refund };
  }
  if (refund.status !== "PROCESSING") {
    return { outcome: "not_processing", refund };
  }

  if (!refund.gatewayRefundRefId) {
    // Submitted-but-unacknowledged. If the claim is fresh, another
    // caller is mid-submission right now — do not submit again.
    // Only a stale claim (submitter crashed/timed out) re-submits,
    // with the same refund_trans_id the gateway dedupes on.
    const PROCESSING_STALE_MS = 30 * 1000;
    const claimAge = Date.now() - new Date(refund.processedAt || refund.createdAt).getTime();
    if (claimAge < PROCESSING_STALE_MS) {
      return { outcome: "processing", refund };
    }
    return submitRefundToGateway(refund, deps);
  }

  const queryStatus = deps.queryGatewayRefundStatus ?? callGatewayRefundStatus;
  let gateway;
  try {
    gateway = await queryStatus(refund.gatewayRefundRefId);
  } catch {
    return { outcome: "unverified", refund };
  }

  const gatewayStatus = String(gateway?.status || "").toLowerCase();

  if (gatewayStatus === "refunded") {
    const completed = await completeRefund(refund, gateway);
    return { outcome: "refunded", refund: completed };
  }
  if (gatewayStatus === "processing") {
    return { outcome: "processing", refund };
  }
  if (gatewayStatus === "failed" || gatewayStatus === "cancelled") {
    const failed = await Refund.findOneAndUpdate(
      { _id: refund._id, status: "PROCESSING" },
      {
        $set: {
          status: "FAILED",
          failureReason: truncate(gateway?.errorReason || "Gateway reported the refund as failed", 255),
        },
      },
      { returnDocument: "after", lean: true }
    );
    return { outcome: "failed", refund: failed || refund };
  }
  return { outcome: "unverified", refund };
};

/**
 * Admin processing entry point. Idempotent and race-safe:
 * REQUESTED/FAILED -> PROCESSING is claimed atomically (exactly one
 * caller reaches the gateway); PROCESSING refunds are verified via
 * syncRefundWithGateway; REFUNDED refunds are returned untouched.
 */
export const processRefund = async (refundId, adminUser, deps = {}) => {
  if (!hasStoreCredentials()) {
    throw httpError(503, "Payment gateway is not configured on the server");
  }

  const refund = await Refund.findById(refundId).lean();
  if (!refund) throw httpError(404, "Refund not found");

  if (refund.status === "REFUNDED") {
    return { outcome: "already_refunded", refund };
  }
  if (refund.status === "PROCESSING") {
    return syncRefundWithGateway(refund, deps);
  }

  const claimed = await Refund.findOneAndUpdate(
    { _id: refund._id, status: { $in: ["REQUESTED", "FAILED"] } },
    {
      $set: {
        status: "PROCESSING",
        processedAt: new Date(),
        failureReason: "",
        requestedBy: adminUser?.id ? new mongoose.Types.ObjectId(adminUser.id) : refund.requestedBy,
      },
    },
    { returnDocument: "after", lean: true }
  );
  if (!claimed) {
    const current = await Refund.findById(refundId).lean();
    if (!current) throw httpError(404, "Refund not found");
    if (current.status === "PROCESSING") return syncRefundWithGateway(current, deps);
    return { outcome: "already_refunded", refund: current };
  }

  return submitRefundToGateway(claimed, deps);
};

/** Admin verify-only entry point (never initiates a NEW submission
 *  except the deduped re-submit inside sync for ref-less PROCESSING). */
export const reconcileRefund = async (refundId, deps = {}) => {
  if (!hasStoreCredentials()) {
    throw httpError(503, "Payment gateway is not configured on the server");
  }
  const refund = await Refund.findById(refundId).lean();
  if (!refund) throw httpError(404, "Refund not found");
  if (refund.status === "REFUNDED") {
    return { outcome: "already_refunded", refund };
  }
  if (refund.status !== "PROCESSING") {
    throw httpError(409, "Refund has not been submitted to the gateway yet. Process it first.");
  }
  return syncRefundWithGateway(refund, deps);
};

export const listRefunds = async (query) => {
  const filter = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.orderId ? { orderId: query.orderId } : {}),
    ...(query.search
      ? {
          $or: [
            { refundRefId: { $regex: escapeRegExpForSearch(query.search), $options: "i" } },
            { paymentTranId: { $regex: escapeRegExpForSearch(query.search), $options: "i" } },
          ],
        }
      : {}),
  };

  const total = await Refund.countDocuments(filter);
  const refunds = await Refund.find(filter)
    .sort({ createdAt: -1 })
    .skip((query.page - 1) * query.limit)
    .limit(query.limit)
    .lean();

  return {
    refunds,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit) || 0,
    },
  };
};

const escapeRegExpForSearch = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const getRefundById = async (id) => {
  const refund = await Refund.findById(id).lean();
  if (!refund) throw httpError(404, "Refund not found");
  return refund;
};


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
