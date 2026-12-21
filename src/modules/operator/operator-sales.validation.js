import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";

/**
 * Input validation for Operator Sales (existing Zod setup).
 * Operator identity is NEVER accepted here — it always comes from the
 * verified JWT + MongoDB lookup (req.user.id) in the auth middleware.
 * Only pagination/search/batch-id params are validated.
 */

export { validateWith };

const objectId = (label) =>
  z.string().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label} id`);

// GET /api/operator/sales/batches
export const salesBatchesQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/operator/sales/batches/:batchId (paid-orders pagination)
export const salesBatchOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Route param: must look like a MongoDB ObjectId.
export const batchIdSchema = objectId("batch");
