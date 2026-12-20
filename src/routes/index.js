import { Router } from "express";
import healthRoutes from "../modules/health/health.routes.js";

const router = Router();

// Add future feature module routes here, e.g.:
// router.use(userRoutes);
// router.use(productRoutes);

router.use(healthRoutes);

export default router;
