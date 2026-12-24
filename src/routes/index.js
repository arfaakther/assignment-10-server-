import { Router } from "express";
import healthRoutes from "../modules/health/health.routes.js";
import cropRoutes from "../modules/crops/crop.routes.js";
import batchRoutes from "../modules/batches/batch.routes.js";
import orderRoutes from "../modules/orders/order.routes.js";
import paymentRoutes from "../modules/payments/payment.routes.js";
import adminRoutes from "../modules/admin/admin.routes.js";
import operatorSalesRoutes from "../modules/operator/operator-sales.routes.js";
import aiRoutes from "../modules/ai/ai.routes.js";
import imgbbRoutes from "../modules/uploads/imgbb.routes.js";

const router = Router();

// Add future feature module routes here, e.g.:
// router.use(userRoutes);

router.use(healthRoutes);
router.use(cropRoutes);
router.use(batchRoutes);
router.use(orderRoutes);
router.use(paymentRoutes);
// Operator sales BEFORE admin: the admin router applies its
// admin-only middleware at router level, which would otherwise
// intercept (and 403) any later-mounted non-admin routes.
router.use(operatorSalesRoutes);
// AI assistant also BEFORE admin (same router-level middleware reason).
router.use(aiRoutes);
// Image uploads (admin/operator) also BEFORE admin for the same reason.
router.use(imgbbRoutes);
router.use(adminRoutes);

export default router;
