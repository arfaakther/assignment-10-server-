import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";
import { ORDER_STATUSES, PAYMENT_STATUSES } from "./order.model.js";

/**
 * Input validation for the Orders module (existing Zod setup).
 * The create body contains ONLY the buyer's choices: which batch, how
 * much, and where to deliver. Prices, totals, statuses, payment
 * status, and buyer/operator identity are never accepted from the
 * client — unknown fields are stripped by Zod and the server fills
 * those in from the batch and the authenticated user record.
 */

export { validateWith };

const objectId = (label) =>
  z.string().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label} id`);

// POST /api/orders
export const createOrderSchema = z.object({
  batchId: objectId("batch"),
  quantityKg: z
    .number()
    .int("Quantity must be a whole number")
    .positive("Quantity must be positive"),
  buyerPhone: z
    .string()
    .trim()
    .min(6, "Buyer phone is required")
    .max(30, "Buyer phone is too long"),
  deliveryAddress: z
    .string()
    .trim()
    .min(1, "Delivery address is required")
    .max(500),
  district: z.string().trim().min(1, "District is required").max(100),
});

// GET /api/orders/mine and /api/orders/operator/mine (shared shape).
export const orderListQuerySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Buyer "my orders" (+ search by order id, batch title, or crop name).
export const buyerOrdersQuerySchema = orderListQuerySchema.extend({
  search: z.string().trim().min(1).max(100).optional(),
});

// Operator "my orders" (+ optional single-batch filter for the batch
// order-details view). Still scoped to the operator in the service —
// batchId can only narrow results within the operator's own orders.
export const operatorOrdersQuerySchema = orderListQuerySchema.extend({
  batchId: objectId("batch").optional(),
});

// Route param: must look like a MongoDB ObjectId.
export const orderIdSchema = objectId("order");
