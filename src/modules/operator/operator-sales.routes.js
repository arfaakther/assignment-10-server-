import { Router } from "express";
import {
  verifyJwt,
  requireVerifiedOperator,
} from "../../middleware/auth.middleware.js";
import {
  getBatchSalesDetail,
  getSalesOverview,
  listBatchSales,
} from "./operator-sales.controller.js";

const router = Router();

// All sales endpoints: verified JWT + role "operator" with
// isVerified === true (401 unauthenticated, 403 otherwise — including
// buyers and admins). Ownership is enforced in the service layer
// via the authenticated operator's id (req.user.id).
router.get("/operator/sales/overview", verifyJwt, requireVerifiedOperator, getSalesOverview);
router.get("/operator/sales/batches", verifyJwt, requireVerifiedOperator, listBatchSales);
router.get("/operator/sales/batches/:batchId", verifyJwt, requireVerifiedOperator, getBatchSalesDetail);

export default router;
