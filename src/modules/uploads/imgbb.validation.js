import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";

/**
 * Input validation for image uploads (existing Zod setup).
 * The client sends the chosen image file as base64 (optionally a data
 * URL) plus an optional display name. Identity/role are never accepted
 * here — they come from the verified JWT + MongoDB lookup (req.user).
 * The detailed file checks (decoded size, real image type by magic
 * bytes) live in imgbb.service.js; this schema only bounds the payload.
 */

export { validateWith };

// POST /api/uploads/imgbb
// ~8M base64 characters ≈ 6 MB of binary, above the 5 MB decoded limit
// enforced in the service (base64 inflates data by ~1/3).
export const imgbbUploadSchema = z.object({
  imageBase64: z
    .string()
    .trim()
    .min(1, "Please choose an image file to upload")
    .max(8_000_000, "Image is too large. Please choose an image up to 5 MB"),
  name: z.string().trim().max(100).optional(),
});
