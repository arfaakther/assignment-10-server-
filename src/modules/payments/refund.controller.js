import * as paymentService from "./payment.service.js";
import {
  refundIdSchema,
  refundListQuerySchema,
  validateWith,
} from "./payment.validation.js";

/**
 * Admin refund handlers (thin layer). Every route is mounted behind
 * verifyJwt + requireRole("admin") in admin.routes.js. Refund money
 * movement itself happens only inside the service, after gateway
 * verification — these handlers never mark anything refunded.
 */

// GET /api/admin/refunds
export const listRefunds = async (req, res, next) => {
  try {
    const query = validateWith(refundListQuerySchema, req.query);
    const { refunds, pagination } = await paymentService.listRefunds(query);

    res.status(200).json({
      success: true,
      message: "Refunds retrieved successfully",
      data: refunds,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/refunds/:id
export const getRefund = async (req, res, next) => {
  try {
    const id = validateWith(refundIdSchema, req.params.id);
    const refund = await paymentService.getRefundById(id);

    res.status(200).json({
      success: true,
      message: "Refund retrieved successfully",
      data: refund,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/admin/refunds/:id/process — request/retry gateway refund.
export const processRefund = async (req, res, next) => {
  try {
    const id = validateWith(refundIdSchema, req.params.id);
    const result = await paymentService.processRefund(id, req.user);

    res.status(200).json({
      success: true,
      message: "Refund processing updated",
      data: { outcome: result.outcome, refund: result.refund },
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/admin/refunds/:id/reconcile — verify gateway refund status.
export const reconcileRefund = async (req, res, next) => {
  try {
    const id = validateWith(refundIdSchema, req.params.id);
    const result = await paymentService.reconcileRefund(id);

    res.status(200).json({
      success: true,
      message: "Refund reconciled successfully",
      data: { outcome: result.outcome, refund: result.refund },
    });
  } catch (error) {
    next(error);
  }
};
