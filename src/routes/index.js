import { Router } from "express";
import healthRoutes from "../modules/health/health.routes.js";
import cropRoutes from "../modules/crops/crop.routes.js";

const router = Router();

// Add future feature module routes here, e.g.:
// router.use(userRoutes);

router.use(healthRoutes);
router.use(cropRoutes);

export default router;
