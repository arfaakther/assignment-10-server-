import { Router } from "express";
import { getHealth } from "./health.controller.js";

const router = Router();

// Mounted under /api in app.js, so this becomes GET /api/health
router.get("/health", getHealth);

export default router;
