import { Router } from "express";
import healthRoutes from "../modules/health/health.routes.js";
import cropRoutes from "../modules/crops/crop.routes.js";
import batchRoutes from "../modules/batches/batch.routes.js";

const router = Router();

// Add future feature module routes here, e.g.:
// router.use(userRoutes);

router.use(healthRoutes);
router.use(cropRoutes);
router.use(batchRoutes);

export default router;
