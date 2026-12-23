import * as adminService from "./admin.service.js";
import {
  adminBatchListQuerySchema,
  adminOperatorIdSchema,
  adminOperatorListQuerySchema,
  adminOrderListQuerySchema,
  adminTransactionListQuerySchema,
  adminUserIdSchema,
  adminUserListQuerySchema,
  operatorVerificationSchema,
  validateWith,
} from "./admin.validation.js";

/**
 * Admin HTTP handlers (thin layer): validate with Zod, call the
 * service, answer with the consistent envelope. Every route here is
 * mounted behind verifyJwt + requireRole("admin") — req.user is the
 * authenticated admin from the database lookup, never client input.
 */

// GET /api/admin/stats
export const getAdminStats = async (req, res, next) => {
  try {
    const stats = await adminService.getAdminStats();
    res.status(200).json({
      success: true,
      message: "Admin statistics retrieved successfully",
      data: stats,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/users
export const listUsers = async (req, res, next) => {
  try {
    const query = validateWith(adminUserListQuerySchema, req.query);
    const { users, pagination } = await adminService.listUsers(query);
    res.status(200).json({
      success: true,
      message: "Users retrieved successfully",
      data: users,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/users/:id
export const getUser = async (req, res, next) => {
  try {
    const id = validateWith(adminUserIdSchema, req.params.id);
    const user = await adminService.getUserById(id);
    res.status(200).json({
      success: true,
      message: "User retrieved successfully",
      data: user,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/operators
export const listOperators = async (req, res, next) => {
  try {
    const query = validateWith(adminOperatorListQuerySchema, req.query);
    const { users, pagination } = await adminService.listOperators(query);
    res.status(200).json({
      success: true,
      message: "Operators retrieved successfully",
      data: users,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/operators/:id
export const getOperator = async (req, res, next) => {
  try {
    const id = validateWith(adminOperatorIdSchema, req.params.id);
    const operator = await adminService.getOperatorById(id);
    res.status(200).json({
      success: true,
      message: "Operator retrieved successfully",
      data: operator,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/revenue/by-category — valid revenue per crop category.
export const getRevenueByCategory = async (req, res, next) => {
  try {
    const data = await adminService.getRevenueByCategory();
    res.status(200).json({
      success: true,
      message: "Revenue by category retrieved successfully",
      data,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/transactions — payment attempt records (paginated),
// with the overall total valid revenue as a summary.
export const listTransactions = async (req, res, next) => {
  try {
    const query = validateWith(adminTransactionListQuerySchema, req.query);
    const { transactions, pagination, totalValidRevenue } =
      await adminService.listAdminTransactions(query);
    res.status(200).json({
      success: true,
      message: "Transactions retrieved successfully",
      data: transactions,
      pagination,
      summary: { totalValidRevenue },
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/admin/operators/:id/verification — approve, reject, or
// unverify. Approving sets user.isVerified=true (what the operator
// middleware checks), so the operator can publish batches immediately;
// unverifying sets it back to false without touching role/batches.
export const setOperatorVerification = async (req, res, next) => {
  try {
    const id = validateWith(adminOperatorIdSchema, req.params.id);
    const { status, reason } = validateWith(operatorVerificationSchema, req.body);
    const operator = await adminService.setOperatorVerification(
      id,
      status,
      reason ?? "",
      req.user
    );
    res.status(200).json({
      success: true,
      message:
        status === "approved"
          ? "Operator approved successfully"
          : status === "unverified"
            ? "Operator unverified successfully"
            : "Operator rejected successfully",
      data: operator,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/batches
export const listBatches = async (req, res, next) => {
  try {
    const query = validateWith(adminBatchListQuerySchema, req.query);
    const { data, pagination } = await adminService.listAdminBatches(query);
    res.status(200).json({
      success: true,
      message: "Batches retrieved successfully",
      data,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/orders
export const listOrders = async (req, res, next) => {
  try {
    const query = validateWith(adminOrderListQuerySchema, req.query);
    const { data, pagination } = await adminService.listAdminOrders(query);
    res.status(200).json({
      success: true,
      message: "Orders retrieved successfully",
      data,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};
