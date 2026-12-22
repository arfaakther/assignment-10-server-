import * as paymentService from "./payment.service.js";
import {
  failedCallbackSchema,
  initiatePaymentSchema,
  ipnCallbackSchema,
  myPaymentsQuerySchema,
  reconcileQuerySchema,
  successCallbackSchema,
  validateWith,
} from "./payment.validation.js";
import { env } from "../../config/env.js";

/**
 * Payment HTTP handlers.
 * - Initiation is buyer-authenticated (route middleware) and returns
 *   the gateway URL; amounts always come from the saved order.
 * - Browser callbacks (success/fail/cancel) are public and their
 *   payloads are never trusted: the service re-validates every success
 *   against SSLCommerz first, and only then do we redirect the buyer
 *   to the frontend page for the verified outcome.
 * - IPN is server-to-server: it never redirects, always JSON.
 */

// Frontend origin for post-payment redirects (validated FRONTEND_URL env).
const frontendOrigin = env.FRONTEND_URL.replace(/\/+$/, "");

const FRONTEND_PATHS = {
  success: "/dashboard/user/payments/success",
  failed: "/dashboard/user/payments/failed",
  cancelled: "/dashboard/user/payments/cancelled",
};

/**
 * Build a frontend redirect URL for a payment outcome. The order id
 * always comes from our database result (order/payment record), never
 * from callback parameters, and the origin is only ever FRONTEND_URL.
 */
export const buildFrontendRedirectUrl = (kind, orderId) => {
  const url = new URL(FRONTEND_PATHS[kind], `${frontendOrigin}/`);
  if (orderId) url.searchParams.set("orderId", String(orderId));
  return url.toString();
};

const redirectToFrontend = (res, kind, result) => {
  const orderId = result.order?._id ?? result.payment?.orderId;
  return res.redirect(302, buildFrontendRedirectUrl(kind, orderId));
};

const callbackResult = (res, message, result) => {
  const { order, payment } = result;
  res.status(200).json({
    success: true,
    message,
    data: {
      outcome: result.outcome,
      orderId: order ? String(order._id) : payment?.orderId,
      tranId: payment?.tranId,
      orderStatus: order?.status,
      paymentStatus: order?.paymentStatus,
      paymentRecordStatus: payment?.status,
    },
  });
};

// GET /api/payments/my-payments — the authenticated buyer's history.
export const getMyPayments = async (req, res, next) => {
  try {
    const query = validateWith(myPaymentsQuerySchema, req.query);
    const { payments, pagination } = await paymentService.listBuyerPayments(
      req.user.id,
      query
    );

    res.status(200).json({
      success: true,
      message: "Payments retrieved successfully",
      data: payments,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/payments/initiate — buyer only (route middleware).
// (Also routed as POST /api/payments/retry: same handler, same guards —
// retrying is just initiating again for an unpaid/failed order.)
export const initiatePayment = async (req, res, next) => {
  try {
    const { orderId } = validateWith(initiatePaymentSchema, req.body);
    const result = await paymentService.initiatePayment(orderId, req.user);

    res.status(200).json({
      success: true,
      message: "Payment initiated successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/payments/success — public gateway browser callback.
// Only a gateway-verified transaction (service re-validates first)
// reaches the redirect; validation failures stay JSON errors and
// never mark anything paid. refund_pending also lands here: the
// payment itself succeeded (the frontend page shows the order's
// actual status, including the pending refund).
export const successCallback = async (req, res, next) => {
  try {
    const body = validateWith(successCallbackSchema, req.body);
    const result = await paymentService.handleSuccessCallback(body);
    return redirectToFrontend(res, "success", result);
  } catch (error) {
    next(error);
  }
};

const SUCCESS_OUTCOMES = [
  "confirmed",
  "recovered",
  "already_processed",
  "superseded_paid",
  "already_valid",
];

// POST /api/payments/fail — public gateway browser callback.
// The service verifies the outcome with SSLCommerz before any state
// change: a gateway-confirmed success settles and lands on the success
// page; anything else (recorded failure, or unverified — no state
// changed) lands on the failed page.
export const failCallback = async (req, res, next) => {
  try {
    const body = validateWith(failedCallbackSchema, req.body);
    const result = await paymentService.handleFailedPayment(body, "FAILED");
    return redirectToFrontend(
      res,
      SUCCESS_OUTCOMES.includes(result.outcome) ? "success" : "failed",
      result
    );
  } catch (error) {
    next(error);
  }
};

// POST /api/payments/cancel — public gateway browser callback.
export const cancelCallback = async (req, res, next) => {
  try {
    const body = validateWith(failedCallbackSchema, req.body);
    const result = await paymentService.handleFailedPayment(body, "CANCELLED");
    return redirectToFrontend(
      res,
      SUCCESS_OUTCOMES.includes(result.outcome) ? "success" : "cancelled",
      result
    );
  } catch (error) {
    next(error);
  }
};

// POST /api/payments/reconcile — admin only (route middleware).
// Recovers payments whose browser callback/IPN was lost by
// re-validating stale INITIATED attempts with SSLCommerz.
export const reconcilePayments = async (req, res, next) => {
  try {
    const { limit } = validateWith(reconcileQuerySchema, req.query);
    const summary = await paymentService.reconcilePayments({ limit });

    res.status(200).json({
      success: true,
      message: "Payment reconciliation completed",
      data: summary,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/payments/ipn — server-to-server Instant Payment Notification.
// VALID goes through the same validation + idempotency path as the
// success redirect; FAILED/CANCELLED take the failure path; anything
// else (EXPIRED, UNATTEMPTED, …) is acknowledged without state changes.
export const ipnCallback = async (req, res, next) => {
  try {
    const body = validateWith(ipnCallbackSchema, req.body);
    const ipnStatus = body.status.toUpperCase();

    if (ipnStatus === "VALID") {
      if (!body.val_id) {
        return res.status(400).json({
          success: false,
          message: "Payment validation failed",
        });
      }
      const result = await paymentService.handleSuccessCallback(body);
      return callbackResult(res, "IPN payment processed", result);
    }

    if (ipnStatus === "FAILED" || ipnStatus === "CANCELLED") {
      const result = await paymentService.handleFailedPayment(body, ipnStatus);
      // Unverifiable right now: ask the gateway to retry the IPN later
      // instead of acknowledging a state we did not record.
      if (result.outcome === "unverified") {
        return res.status(502).json({
          success: false,
          message: "Payment verification unavailable",
        });
      }
      return callbackResult(res, "IPN payment recorded", result);
    }

    return res.status(200).json({
      success: true,
      message: "IPN notification received",
      data: { ignored: true, ipnStatus },
    });
  } catch (error) {
    next(error);
  }
};
