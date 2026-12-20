import * as cropService from "./crop.service.js";
import {
  adminCropListQuerySchema,
  createCropSchema,
  cropIdSchema,
  publicCropListQuerySchema,
  updateCropSchema,
  validateWith,
} from "./crop.validation.js";

/**
 * Crop HTTP handlers. Thin layer only: validate input with Zod, call the
 * service, send a consistent JSON response. Errors go to the existing
 * global error handler via next(error).
 */

// GET /api/crops — public, active crops only.
export const getPublicCrops = async (req, res, next) => {
  try {
    const query = validateWith(publicCropListQuerySchema, req.query);
    const { crops, pagination } = await cropService.listPublicCrops(query);

    res.status(200).json({
      success: true,
      message: "Crops retrieved successfully",
      data: crops,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/crops/admin — admin only, includes inactive crops.
export const getAdminCrops = async (req, res, next) => {
  try {
    const query = validateWith(adminCropListQuerySchema, req.query);
    const { crops, pagination } = await cropService.listAllCrops(query);

    res.status(200).json({
      success: true,
      message: "Crops retrieved successfully",
      data: crops,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/crops — admin only.
export const createCrop = async (req, res, next) => {
  try {
    const data = validateWith(createCropSchema, req.body);
    const crop = await cropService.createCrop(data);

    res.status(201).json({
      success: true,
      message: "Crop created successfully",
      data: crop,
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/crops/:id — admin only (can also change isActive).
export const updateCrop = async (req, res, next) => {
  try {
    const id = validateWith(cropIdSchema, req.params.id);
    const data = validateWith(updateCropSchema, req.body);
    const crop = await cropService.updateCrop(id, data);

    res.status(200).json({
      success: true,
      message: "Crop updated successfully",
      data: crop,
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/crops/:id — admin only; service returns 409 if a batch
// references this crop (deactivate instead).
export const deleteCrop = async (req, res, next) => {
  try {
    const id = validateWith(cropIdSchema, req.params.id);
    const { id: deletedId } = await cropService.deleteCrop(id);

    res.status(200).json({
      success: true,
      message: "Crop deleted successfully",
      data: { id: deletedId },
    });
  } catch (error) {
    next(error);
  }
};
