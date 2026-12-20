import { z } from "zod";

/**
 * Input validation for the Crops module (existing Zod setup).
 * Every request body / query / param is checked here before it reaches
 * the service layer, so bad data gets a clear 400 instead of reaching
 * MongoDB. Unknown fields in bodies are stripped by Zod — only the
 * fields listed here can ever be written.
 */

const cropName = z.string().trim().min(1, "Crop name is required").max(100);
const cropCategory = z
  .string()
  .trim()
  .min(1, "Crop category is required")
  .max(100);
const cropImage = z.string().trim().min(1, "Crop image is required").max(2048);
const cropSeason = z.string().trim().min(1, "Crop season is required").max(50);
const cropDescription = z
  .string()
  .trim()
  .min(1, "Crop description is required")
  .max(2000);

// POST /api/crops — all fields required except isActive.
export const createCropSchema = z.object({
  name: cropName,
  category: cropCategory,
  image: cropImage,
  season: cropSeason,
  description: cropDescription,
  isActive: z.boolean().optional(),
});

// PATCH /api/crops/:id — every field optional (isActive included, so an
// admin can deactivate/reactivate), but at least one must be provided.
export const updateCropSchema = z
  .object({
    name: cropName.optional(),
    category: cropCategory.optional(),
    image: cropImage.optional(),
    season: cropSeason.optional(),
    description: cropDescription.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided to update",
  });

// GET /api/crops (public): category filter, name search, pagination.
// Note: no isActive here — the public only ever sees active crops.
export const publicCropListQuerySchema = z.object({
  category: z.string().trim().min(1).max(100).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/crops/admin: same, plus the admin may filter by isActive.
export const adminCropListQuerySchema = publicCropListQuerySchema.extend({
  isActive: z.enum(["true", "false"]).optional(),
});

// Route param: must look like a MongoDB ObjectId (24 hex characters).
export const cropIdSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{24}$/, "Invalid crop id");

/**
 * Parse data with a schema, or throw a clean 400 error that the existing
 * global error handler turns into { success: false, message }.
 * Only the first problem is reported, in beginner-readable form.
 */
export const validateWith = (schema, data) => {
  const result = schema.safeParse(data);

  if (!result.success) {
    const issue = result.error.issues[0];
    const error = new Error(
      issue
        ? `${issue.path.join(".") || "request"}: ${issue.message}`
        : "Invalid request data"
    );
    error.statusCode = 400;
    throw error;
  }

  return result.data;
};
