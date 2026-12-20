import { Router } from "express";
import { verifyJwt, requireAdmin } from "../../middleware/auth.middleware.js";
import {
  createCrop,
  deleteCrop,
  getAdminCrops,
  getPublicCrops,
  updateCrop,
} from "./crop.controller.js";

const router = Router();

// Public: anyone can browse active crops (no token needed).
router.get("/crops", getPublicCrops);

// Admin-only routes: a verified Better Auth JWT is required, and the
// caller's current role in MongoDB must be "admin"
// (unauthenticated -> 401, wrong role -> 403).
router.get("/crops/admin", verifyJwt, requireAdmin, getAdminCrops);
router.post("/crops", verifyJwt, requireAdmin, createCrop);
router.patch("/crops/:id", verifyJwt, requireAdmin, updateCrop);
router.delete("/crops/:id", verifyJwt, requireAdmin, deleteCrop);

export default router;
