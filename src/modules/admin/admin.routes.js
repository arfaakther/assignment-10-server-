import { Router } from "express";
import { verifyJwt, requireRole } from "../../middleware/auth.middleware.js";
import {
  getAdminStats,
  getOperator,
  getRevenueByCategory,
  getUser,
  listBatches,
  listOperators,
  listOrders,
  listTransactions,
  listUsers,
  setOperatorVerification,
} from "./admin.controller.js";
import {
  getRefund,
  listRefunds,
  processRefund,
  reconcileRefund,
} from "../payments/refund.controller.js";

const router = Router();

// Every admin route requires a verified JWT whose CURRENT role in
// MongoDB is "admin" (401 unauthenticated, 403 non-admin). There is
// deliberately no endpoint here to create/promote admins — the first
// admin is provisioned by the server owner directly in MongoDB.
router.use(verifyJwt, requireRole("admin"));

router.get("/admin/stats", getAdminStats);
router.get("/admin/revenue/by-category", getRevenueByCategory);
router.get("/admin/transactions", listTransactions);

router.get("/admin/users", listUsers);
router.get("/admin/users/:id", getUser);

router.get("/admin/operators", listOperators);
router.get("/admin/operators/:id", getOperator);
router.patch("/admin/operators/:id/verification", setOperatorVerification);

router.get("/admin/batches", listBatches);
router.get("/admin/orders", listOrders);

// Refund lifecycle (H5): cases are created automatically when a
// validated payment cannot settle; admins process/reconcile them here.
router.get("/admin/refunds", listRefunds);
router.get("/admin/refunds/:id", getRefund);
router.post("/admin/refunds/:id/process", processRefund);
router.post("/admin/refunds/:id/reconcile", reconcileRefund);

export default router;
