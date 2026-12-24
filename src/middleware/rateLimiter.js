import { rateLimit } from "express-rate-limit";

// Limits API requests per IP address.
// 100 requests per 15 minutes is a simple starting point.
//
// Read-only session-status checks are skipped: the frontend calls
// GET /api/auth/get-session (Navbar/dashboards, refetched on window
// focus) and GET /api/auth/token (before every data request). Counting
// those against the same small budget made normal browsing exhaust the
// limit and fail login/session checks with 429s. Credential endpoints
// (sign-in/sign-up), sign-out, and all data APIs stay limited.
const SESSION_POLL =
  /\/auth\/(get-session|token|jwks|ok)\/?$/;

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "GET" && SESSION_POLL.test(req.path || ""),
  message: {
    success: false,
    message: "Too many requests from this IP, please try again later.",
  },
});

export default apiLimiter;
