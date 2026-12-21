import { Router } from "express";
import {
  verifyJwt,
  requireVerifiedOperator,
} from "../../middleware/auth.middleware.js";
import {
  createBatch,
  deleteBatch,
  getMyBatches,
  getPublicBatch,
  getPublicBatches,
  updateBatch,
} from "./batch.controller.js";

const router = Router();

// Public browsing (no token needed). The specific "operator/mine" route
// is registered BEFORE "/:id" so "operator" is never read as a batch id.
router.get("/batches", getPublicBatches);
router.get("/batches/operator/mine", verifyJwt, requireVerifiedOperator, getMyBatches);
router.get("/batches/:id", getPublicBatch);

// Verified operators only: valid Bearer JWT + role "operator" in MongoDB
// + isVerified === true (unauthenticated -> 401, otherwise -> 403).
// Ownership of the specific batch is then enforced in the service.
router.post("/batches", verifyJwt, requireVerifiedOperator, createBatch);
router.patch("/batches/:id", verifyJwt, requireVerifiedOperator, updateBatch);
router.delete("/batches/:id", verifyJwt, requireVerifiedOperator, deleteBatch);

export default router;
