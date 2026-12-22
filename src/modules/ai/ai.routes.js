import { Router } from "express";
import {
  verifyJwt,
  requireBuyerOrVerifiedOperator,
} from "../../middleware/auth.middleware.js";
import { chatWithAssistant } from "./ai.controller.js";

const router = Router();

// Buyers and verified operators only (401 unauthenticated, 403 for
// admins/unverified operators). The endpoint is additionally covered
// by the existing global API rate limiter in app.js.
router.post("/ai/chat", verifyJwt, requireBuyerOrVerifiedOperator, chatWithAssistant);

export default router;
