import { Router } from "express";
import { verifyJwt, requireRole } from "../../middleware/auth.middleware.js";
import {
  cancelCallback,
  failCallback,
  initiatePayment,
  ipnCallback,
  successCallback,
} from "./payment.controller.js";

const router = Router();

// Buyer initiation: verified JWT + role "user" (req.user from MongoDB).
router.post("/payments/initiate", verifyJwt, requireRole("user"), initiatePayment);

// Public callbacks: SSLCommerz (browser redirect + server-to-server
// IPN) must be able to reach these without a session. That is safe
// because every result is independently validated against SSLCommerz
// and our own order records in the service layer — the callback
// payload alone never changes an order.
router.post("/payments/success", successCallback);
router.post("/payments/fail", failCallback);
router.post("/payments/cancel", cancelCallback);
router.post("/payments/ipn", ipnCallback);

export default router;
