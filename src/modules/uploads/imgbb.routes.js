import { Router } from "express";
import { requireRole, verifyJwt } from "../../middleware/auth.middleware.js";
import { uploadImage } from "./imgbb.controller.js";

const router = Router();

// Image uploads for the admin crop form and the operator batch form.
// Both forms already require a verified session with one of these
// roles to save, so uploads require the same (401 unauthenticated,
// 403 for buyers). Identity/role are verified from the JWT and the
// database by the existing middleware — never from the request body.
// The endpoint is additionally covered by the global API rate limiter.
router.post("/uploads/imgbb", verifyJwt, requireRole("admin", "operator"), uploadImage);

export default router;
