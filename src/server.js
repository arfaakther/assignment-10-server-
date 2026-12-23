import mongoose from "mongoose";
import { env } from "./config/env.js";
import connectDB from "./config/database.js";
import { markShuttingDown } from "./modules/health/health.controller.js";

// Strip credentials from any error text before it reaches logs.
const sanitize = (message) =>
  String(message || "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s]*@/gi, "$1***@")
    .slice(0, 300);

const describeError = (error) =>
  `${error?.name || "Error"}${error?.code ? ` code=${error.code}` : ""}: ${sanitize(error?.message)}`;

let server = null;
let shutdownPromise = null;

const shutdown = (reason, exitCode = 0) => {
  // Dedupe: repeated signals (or a fatal error during shutdown)
  // join the same shutdown instead of running cleanup twice.
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    markShuttingDown();
    console.log(`${reason} received: shutting down gracefully...`);

    // Bounded grace: in-flight requests may finish, but shutdown
    // itself can never hang forever.
    const forceTimer = setTimeout(() => {
      console.error("Graceful shutdown timed out; forcing exit");
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    try {
      if (server) {
        // Stop accepting new connections and wait for in-flight
        // requests to finish (closeIdleConnections releases idle
        // keep-alive sockets so they cannot stall the drain).
        await new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeIdleConnections?.();
        });
      }
      // Shared connection: Better Auth uses this same Mongoose
      // connection (see modules/auth), so closing it here closes
      // the one and only MongoDB client this process owns.
      await mongoose.connection.close();
      clearTimeout(forceTimer);
      console.log("Shutdown complete");
    } catch (error) {
      clearTimeout(forceTimer);
      console.error(`Error during shutdown: ${describeError(error)}`);
      process.exit(1);
    }
    process.exit(exitCode);
  })();

  return shutdownPromise;
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// Fatal runtime errors: log safely (no secrets/stack), then controlled
// shutdown with a non-zero exit — never pretend to continue.
process.on("unhandledRejection", (reason) => {
  console.error(`Unhandled rejection: ${describeError(reason)}`);
  void shutdown("Unhandled rejection", 1);
});
process.on("uncaughtException", (error) => {
  console.error(`Uncaught exception: ${describeError(error)}`);
  void shutdown("Uncaught exception", 1);
});

const startServer = async () => {
  // Connect to MongoDB first, then load the app. Better Auth (loaded via
  // app.js) reuses this same Mongoose connection, so the connection must
  // exist before the auth instance is created. Still only ONE connection.
  // Any failure here (missing/invalid/unreachable MongoDB) is fatal:
  // caught below, logged safely, exit 1 — we never listen without DB.
  await connectDB(env.MONGODB_URI);
  const { default: app } = await import("./app.js");

  server = app.listen(env.PORT, () => {
    console.log(
      `Server running in ${env.NODE_ENV} mode on port ${env.PORT}`
    );
    console.log(`Health check: http://localhost:${env.PORT}/api/health`);
    console.log(`Auth check: http://localhost:${env.PORT}/api/auth/ok`);
  });

  server.on("error", (error) => {
    console.error(`Server failed to start: ${describeError(error)}`);
    void shutdown("Server error", 1);
  });
};

startServer().catch((error) => {
  console.error(`Failed to start server: ${describeError(error)}`);
  process.exit(1);
});
