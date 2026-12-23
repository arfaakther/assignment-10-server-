import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";
import { PAYMENT_STATUSES as GATEWAY_PAYMENT_STATUSES } from "./payment.model.js";
import { REFUND_STATUSES } from "./refund.model.js";

/**
 * Input validation for the Payments module (existing Zod setup).
 * Initiation accepts ONLY an orderId — amount, tranId, and status are
 * always decided on the server. Callback bodies come from SSLCommerz
 * as form fields; we validate their shape, then never trust their
 * contents without matching/validating against our own records and
 * the gateway's Validation API.
 */

export { validateWith };

const objectId = (label) =>
  z.string().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label} id`);

// POST /api/payments/initiate
export const initiatePaymentSchema = z.object({
  orderId: objectId("order"),
});

// SSLCommerz callbacks post tran_id + val_id (+ status etc.). For the
// success/IPN paths val_id is mandatory because it is what we send to
// the Validation API; for fail/cancel it may be empty.
export const successCallbackSchema = z.object({
  tran_id: z.string().trim().min(1, "tran_id is required").max(30),
  val_id: z.string().trim().min(1, "val_id is required").max(50),
});

export const failedCallbackSchema = z.object({
  tran_id: z.string().trim().min(1, "tran_id is required").max(30),
  val_id: z.string().trim().max(50).optional(),
  card_type: z.string().trim().max(50).optional(),
});

// GET /api/payments/my-payments — buyer's payment history.
export const myPaymentsQuerySchema = z.object({
  status: z.enum(GATEWAY_PAYMENT_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/admin/refunds
export const refundListQuerySchema = z.object({
  status: z.enum(REFUND_STATUSES).optional(),
  orderId: objectId("order").optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Route param for refund endpoints.
export const refundIdSchema = objectId("refund");

// POST /api/payments/reconcile (admin only) — bounded batch size.
export const reconcileQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const ipnCallbackSchema = z.object({
  tran_id: z.string().trim().min(1, "tran_id is required").max(30),
  val_id: z.string().trim().max(50).optional(),
  status: z.string().trim().min(1, "status is required").max(20),
  card_type: z.string().trim().max(50).optional(),
});
