import { Router } from "express";
import {
  verifyJwt,
  requireRole,
  requireAdmin,
} from "../../middleware/auth.middleware.js";
import {
  cancelCallback,
  failCallback,
  getMyPayments,
  initiatePayment,
  ipnCallback,
  reconcilePayments,
  successCallback,
} from "./payment.controller.js";

const router = Router();

// Buyer payment history (own payments only, derived from own orders).
router.get("/payments/my-payments", verifyJwt, requireRole("user"), getMyPayments);

// Buyer initiation / retry: verified JWT + role "user" (req.user from
// MongoDB). "/retry" is an alias of "/initiate" — same service logic
// and guards (only unpaid/failed pending orders, one live claim).
router.post("/payments/initiate", verifyJwt, requireRole("user"), initiatePayment);
router.post("/payments/retry", verifyJwt, requireRole("user"), initiatePayment);

// Admin-only manual reconciliation trigger (bounded, overlap-guarded).
// Deliberately NOT public: it must never be triggerable by buyers or
// unauthenticated callers.
router.post("/payments/reconcile", verifyJwt, requireAdmin, reconcilePayments);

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
