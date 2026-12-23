import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";
import { BATCH_STATUSES } from "../batches/batch.model.js";
import { ORDER_STATUSES, PAYMENT_STATUSES } from "../orders/order.model.js";
import { PAYMENT_STATUSES as GATEWAY_PAYMENT_STATUSES } from "../payments/payment.model.js";

export { validateWith };

const objectId = (label) =>
  z.string().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label} id`);

// GET /api/admin/users
export const adminUserListQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  role: z.enum(["user", "operator", "admin"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/admin/operators
export const adminOperatorListQuerySchema = z.object({
  verification: z.enum(["all", "pending", "verified", "rejected"]).default("all"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// PATCH /api/admin/operators/:id/verification
// Approving sets isVerified=true (the middleware source of truth);
// rejecting requires a reason and keeps isVerified=false; unverifying
// a verified operator returns them to the pending pool (isVerified=false,
// review status "unverified") without changing their role.
export const operatorVerificationSchema = z
  .object({
    status: z.enum(["approved", "rejected", "unverified"]),
    reason: z.string().trim().min(1, "A rejection reason is required").max(500).optional(),
  })
  .refine((data) => data.status !== "rejected" || Boolean(data.reason?.trim()), {
    message: "A rejection reason is required",
    path: ["reason"],
  });

// GET /api/admin/transactions — actual Payment attempt records,
// optionally filtered by gateway payment status.
export const adminTransactionListQuerySchema = z.object({
  status: z.enum(GATEWAY_PAYMENT_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/admin/batches
export const adminBatchListQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  status: z.enum(BATCH_STATUSES).optional(),
  district: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/admin/orders
export const adminOrderListQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Route params
export const adminUserIdSchema = objectId("user");
export const adminOperatorIdSchema = objectId("operator");
