import { Router } from "express";
import {
  verifyJwt,
  requireRole,
  requireVerifiedOperator,
} from "../../middleware/auth.middleware.js";
import {
  createOrder,
  getMyOrders,
  getOperatorOrders,
  getOrderById,
} from "./order.controller.js";

const router = Router();

// Specific "mine" routes are registered BEFORE "/:id" so neither
// "mine"/"my-orders" nor "operator" is ever read as an order id.
router.get("/orders/mine", verifyJwt, requireRole("user"), getMyOrders);
router.get("/orders/my-orders", verifyJwt, requireRole("user"), getMyOrders);
router.get(
  "/orders/operator/mine",
  verifyJwt,
  requireVerifiedOperator,
  getOperatorOrders
);
router.get("/orders/:id", verifyJwt, requireRole("user"), getOrderById);

// Buyers only (role "user"). Operators/admins get 403 here — identity
// always comes from the verified JWT + MongoDB lookup (req.user).
router.post("/orders", verifyJwt, requireRole("user"), createOrder);

export default router;
