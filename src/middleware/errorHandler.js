import { env } from "../config/env.js";

// Global error handler. Express recognises error middleware by its
// 4 parameters (err, req, res, next) — keep all four.
const errorHandler = (err, req, res, next) => {
  console.error(err);

  const statusCode = err.statusCode || 500;
  const isServerError = statusCode === 500;

  res.status(statusCode).json({
    success: false,
    // Do not leak internal error details in production
    message:
      isServerError && env.NODE_ENV === "production"
        ? "Internal server error"
        : err.message || "Internal server error",
  });
};

export default errorHandler;
