import * as salesService from "./operator-sales.service.js";
import {
  batchIdSchema,
  salesBatchOrdersQuerySchema,
  salesBatchesQuerySchema,
  validateWith,
} from "./operator-sales.validation.js";

/**
 * Operator sales HTTP handlers (thin layer). Operator identity always
 * comes from req.user (verified JWT + fresh MongoDB lookup) — client
 * supplied operator ids are never accepted (route middleware enforces
 * verified-operator access before these run).
 */

// GET /api/operator/sales/overview
export const getSalesOverview = async (req, res, next) => {
  try {
    const overview = await salesService.getSalesOverview(req.user.id);

    res.status(200).json({
      success: true,
      message: "Sales overview retrieved successfully",
      data: overview,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/operator/sales/batches
export const listBatchSales = async (req, res, next) => {
  try {
    const query = validateWith(salesBatchesQuerySchema, req.query);
    const { batches, pagination } = await salesService.listBatchSales(
      req.user.id,
      query
    );

    res.status(200).json({
      success: true,
      message: "Batch sales retrieved successfully",
      data: batches,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/operator/sales/batches/:batchId
export const getBatchSalesDetail = async (req, res, next) => {
  try {
    const batchId = validateWith(batchIdSchema, req.params.batchId);
    const query = validateWith(salesBatchOrdersQuerySchema, req.query);
    const detail = await salesService.getBatchSalesDetail(
      req.user.id,
      batchId,
      query
    );

    res.status(200).json({
      success: true,
      message: "Batch sales detail retrieved successfully",
      data: detail,
    });
  } catch (error) {
    next(error);
  }
};
