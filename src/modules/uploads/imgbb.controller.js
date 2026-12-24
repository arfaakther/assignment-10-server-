import * as imgbbService from "./imgbb.service.js";
import { imgbbUploadSchema, validateWith } from "./imgbb.validation.js";

/**
 * Image upload HTTP handler (thin layer): validate the payload,
 * delegate the ImgBB upload to the service. Identity and role always
 * come from req.user (verified JWT + MongoDB lookup) — enforced by
 * the route middleware; the client can never supply them.
 *
 * On success only the direct image URL is returned; the frontend
 * saves it through the existing crop/batch endpoints, so the stored
 * `image` fields and API response formats are unchanged.
 */

// POST /api/uploads/imgbb — admin or operator (route middleware).
export const uploadImage = async (req, res, next) => {
  try {
    const { imageBase64, name } = validateWith(imgbbUploadSchema, req.body);
    const result = await imgbbService.uploadBase64Image({ imageBase64, name });

    res.status(200).json({
      success: true,
      message: "Image uploaded successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};
