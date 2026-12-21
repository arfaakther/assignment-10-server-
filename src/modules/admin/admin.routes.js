import { Router } from "express";
import { verifyJwt, requireRole } from "../../middleware/auth.middleware.js";
import {
  getAdminStats,
  getOperator,
  getUser,
  listBatches,
  listOperators,
  listOrders,
  listUsers,
  setOperatorVerification,
} from "./admin.controller.js";

const router = Router();

// Every admin route requires a verified JWT whose CURRENT role in
// MongoDB is "admin" (401 unauthenticated, 403 non-admin). There is
// deliberately no endpoint here to create/promote admins — the first
// admin is provisioned by the server owner directly in MongoDB.
router.use(verifyJwt, requireRole("admin"));

router.get("/admin/stats", getAdminStats);

router.get("/admin/users", listUsers);
router.get("/admin/users/:id", getUser);

router.get("/admin/operators", listOperators);
router.get("/admin/operators/:id", getOperator);
router.patch("/admin/operators/:id/verification", setOperatorVerification);

router.get("/admin/batches", listBatches);
router.get("/admin/orders", listOrders);

export default router;
