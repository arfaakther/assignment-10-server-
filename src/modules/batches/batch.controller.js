import * as batchService from "./batch.service.js";
import {
  batchIdSchema,
  createBatchSchema,
  operatorBatchListQuerySchema,
  publicBatchListQuerySchema,
  updateBatchSchema,
  validateWith,
} from "./batch.validation.js";

/**
 * Batch HTTP handlers (thin layer): validate with Zod, call the
 * service, answer with the consistent envelope. Operator identity is
 * always req.user — set by the auth middleware from the verified JWT
 * plus a fresh MongoDB lookup — never from the request body.
 */

// GET /api/batches — public, open batches by default.
export const getPublicBatches = async (req, res, next) => {
  try {
    const query = validateWith(publicBatchListQuerySchema, req.query);
    const { batches, pagination } = await batchService.listPublicBatches(query);

    res.status(200).json({
      success: true,
      message: "Batches retrieved successfully",
      data: batches,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/batches/:id — public detail (cancelled batches stay hidden).
export const getPublicBatch = async (req, res, next) => {
  try {
    const id = validateWith(batchIdSchema, req.params.id);
    const batch = await batchService.getPublicBatchById(id);

    res.status(200).json({
      success: true,
      message: "Batch retrieved successfully",
      data: batch,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/batches — verified operator only (route middleware).
export const createBatch = async (req, res, next) => {
  try {
    const data = validateWith(createBatchSchema, req.body);
    const batch = await batchService.createBatch(data, req.user);

    res.status(201).json({
      success: true,
      message: "Batch created successfully",
      data: batch,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/batches/operator/mine — verified operator's own batches.
export const getMyBatches = async (req, res, next) => {
  try {
    const query = validateWith(operatorBatchListQuerySchema, req.query);
    const { batches, pagination } = await batchService.listOperatorBatches(
      req.user.id,
      query
    );

    res.status(200).json({
      success: true,
      message: "Batches retrieved successfully",
      data: batches,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/batches/:id — verified operator, own batch only.
export const updateBatch = async (req, res, next) => {
  try {
    const id = validateWith(batchIdSchema, req.params.id);
    const data = validateWith(updateBatchSchema, req.body);
    const batch = await batchService.updateBatch(id, data, req.user);

    res.status(200).json({
      success: true,
      message: "Batch updated successfully",
      data: batch,
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/batches/:id — verified operator, own batch only,
// and only when no orders reference it (409 otherwise).
export const deleteBatch = async (req, res, next) => {
  try {
    const id = validateWith(batchIdSchema, req.params.id);
    const { id: deletedId } = await batchService.deleteBatch(id, req.user);

    res.status(200).json({
      success: true,
      message: "Batch deleted successfully",
      data: { id: deletedId },
    });
  } catch (error) {
    next(error);
  }
};
