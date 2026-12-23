import mongoose from "mongoose";

// mongoose readyState: 0=disconnected, 1=connected, 2=connecting, 3=disconnecting
const databaseStates = [
  "disconnected",
  "connected",
  "connecting",
  "disconnecting",
];

let shuttingDown = false;

// Called by server.js at the start of graceful shutdown so health
// stops reporting ready while in-flight work drains.
export const markShuttingDown = () => {
  shuttingDown = true;
};

/**
 * Truthful health: 200 only when MongoDB is actually connected and
 * the process is not shutting down; otherwise 503. Uses only the
 * in-memory connection state — no database query per request, and
 * no connection details/secrets in the response.
 */
export const getHealth = (req, res) => {
  const database = databaseStates[mongoose.connection.readyState] ?? "unknown";
  const healthy = mongoose.connection.readyState === 1 && !shuttingDown;

  res.status(healthy ? 200 : 503).json({
    success: healthy,
    status: healthy ? "healthy" : "unhealthy",
    message: healthy ? "CropShop API is running" : "CropShop API is unavailable",
    timestamp: new Date().toISOString(),
    database,
    uptime: Math.round(process.uptime()),
  });
};
