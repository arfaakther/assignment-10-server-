import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";
import { BATCH_STATUSES } from "./batch.model.js";

/**
 * Input validation for the Batches module (existing Zod setup).
 * Bodies are plain JSON numbers/strings; query params arrive as strings
 * and are coerced. Unknown body fields are stripped by Zod — in
 * particular clients cannot set operator identity, availableKg, or
 * sold quantities; those are always decided on the server.
 */

export { validateWith };

const objectId = (label) =>
  z.string().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label} id`);

const title = z.string().trim().min(1, "Title is required").max(150);
const description = z
  .string()
  .trim()
  .min(1, "Description is required")
  .max(2000);
const image = z.string().trim().min(1, "Image is required").max(2048);
const district = z.string().trim().min(1, "District is required").max(100);
const harvestDate = z.coerce.date({ error: "Harvest date must be a valid date" });

// Calendar date (YYYY-MM-DD) of `date` in Bangladesh (Asia/Dhaka).
// Comparing these strings compares Dhaka calendar days lexicographically,
// so a valid future Bangladesh date is never rejected just because its
// UTC timestamp falls on the previous UTC day (and vice versa).
const BANGLADESH_TIME_ZONE = "Asia/Dhaka";
const dhakaCalendarDate = (date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: BANGLADESH_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

const isFutureHarvestDate = (date) =>
  dhakaCalendarDate(date) > dhakaCalendarDate(new Date());
const totalKg = z
  .number()
  .int("Total quantity must be a whole number")
  .positive("Total quantity must be positive");
const minOrderKg = z
  .number()
  .int("Minimum order must be a whole number")
  .positive("Minimum order must be positive");
const pricePerKg = z.number().positive("Price per kg must be positive");
const deliveryCharge = z
  .number()
  .min(0, "Delivery charge cannot be negative");

// POST /api/batches — cropId picks an existing active crop; everything
// else is batch details. Cross-field rule: min order cannot exceed total.
export const createBatchSchema = z
  .object({
    cropId: objectId("crop"),
    title,
    description,
    image,
    district,
    harvestDate,
    totalKg,
    minOrderKg,
    pricePerKg,
    deliveryCharge: deliveryCharge.optional().default(0),
  })
  .refine((data) => data.minOrderKg <= data.totalKg, {
    message: "Minimum order cannot exceed total quantity",
    path: ["minOrderKg"],
  })
  // Creation only: harvest date must be a FUTURE calendar date in
  // Bangladesh — yesterday and today (Asia/Dhaka) are both rejected.
  .refine((data) => isFutureHarvestDate(data.harvestDate), {
    message: "Harvest date must be in the future",
    path: ["harvestDate"],
  });

// PATCH /api/batches/:id (owner, open batches) — all optional, at least
// one required. status moves are validated against the transition map
// in the service. Note: no operatorId/availableKg fields exist here.
export const updateBatchSchema = z
  .object({
    cropId: objectId("crop").optional(),
    title: title.optional(),
    description: description.optional(),
    image: image.optional(),
    district: district.optional(),
    harvestDate: harvestDate.optional(),
    totalKg: totalKg.optional(),
    minOrderKg: minOrderKg.optional(),
    pricePerKg: pricePerKg.optional(),
    deliveryCharge: deliveryCharge.optional(),
    status: z.enum(BATCH_STATUSES).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided to update",
  });

// GET /api/batches (public): search title/crop, filter by crop,
// category, district, price range; sort; 9 per page by default.
// Public status filter may name open/dispatched/delivered — never
// "cancelled" (cancelled batches are invisible publicly).
export const publicBatchListQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  cropId: objectId("crop").optional(),
  cropName: z.string().trim().min(1).max(100).optional(),
  category: z.string().trim().min(1).max(100).optional(),
  district: z.string().trim().min(1).max(100).optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  status: z.enum(["open", "dispatched", "delivered"]).optional(),
  sort: z
    .enum(["newest", "price-asc", "price-desc", "price_low_to_high", "price_high_to_low"])
    .default("newest"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(9),
});

// GET /api/batches/operator/mine: the operator's own batches, any status.
export const operatorBatchListQuerySchema = z.object({
  status: z.enum(BATCH_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Route param: must look like a MongoDB ObjectId.
export const batchIdSchema = objectId("batch");
