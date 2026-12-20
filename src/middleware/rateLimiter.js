import { rateLimit } from "express-rate-limit";

// Limits API requests per IP address.
// 100 requests per 15 minutes is a simple starting point.
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests from this IP, please try again later.",
  },
});

export default apiLimiter;
