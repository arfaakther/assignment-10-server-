import { Router } from "express";
import healthRoutes from "../modules/health/health.routes.js";
import cropRoutes from "../modules/crops/crop.routes.js";
import batchRoutes from "../modules/batches/batch.routes.js";
import orderRoutes from "../modules/orders/order.routes.js";
import paymentRoutes from "../modules/payments/payment.routes.js";
import adminRoutes from "../modules/admin/admin.routes.js";

const router = Router();

// Add future feature module routes here, e.g.:
// router.use(userRoutes);

router.use(healthRoutes);
router.use(cropRoutes);
router.use(batchRoutes);
router.use(orderRoutes);
router.use(paymentRoutes);
router.use(adminRoutes);

export default router;
