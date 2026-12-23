import mongoose from "mongoose";

// Strip credentials from any error text before it reaches logs
// (driver messages can embed the URI/hosts): "scheme://***@rest".
const sanitizeErrorMessage = (message) =>
  String(message || "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s]*@/gi, "$1***@")
    .slice(0, 300);

// Shared connection promise (idempotency): every caller — server.js
// startup, the ensureDatabase middleware in app.js (the Vercel/serverless
// entry point, where app.js is imported directly), the seed script, and
// the Better Auth adapter proxy's createIndex — awaits this ONE promise,
// so Mongoose opens a single connection no matter how many callers ask
// concurrently. It is cleared again when the attempt fails (or the
// connection later closes), so a future invocation can retry instead of
// being stuck with a permanently rejected/cached promise.
let connectionPromise = null;

// If the underlying connection ever closes (graceful shutdown in
// server.js, seed disconnect), forget the cached promise while nothing
// is connecting, so the next connectDB() call can reconnect cleanly.
mongoose.connection.on("disconnected", () => {
  if (mongoose.connection.readyState === 0) {
    connectionPromise = null;
  }
});

// Connect to MongoDB (idempotent). Fail-fast: a missing/invalid/
// unreachable database is a FATAL error (rejects) — callers must never
// report ready without MongoDB, and connectDB only resolves once
// Mongoose has actually connected.
const connectDB = (uri) => {
  if (!uri || !String(uri).trim()) {
    return Promise.reject(
      new Error(
        "MONGODB_URI is required but not set. Add it to .env (see .env.example)."
      )
    );
  }

  // Already connected (e.g. by server.js before app.js was imported):
  // reuse that connection instead of opening a second one.
  if (mongoose.connection.readyState === 1) {
    connectionPromise ??= Promise.resolve(mongoose);
    return connectionPromise;
  }

  // A connection attempt is already running (or has succeeded): share it.
  if (connectionPromise) return connectionPromise;

  const promise = (async () => {
    try {
      // Which database? The name in the URI path wins
      // (e.g. "...mongodb.net/krishihaat?..." -> "krishihaat").
      // If the URI has NO database name, the MongoDB driver silently
      // defaults to a database called "test" — so fall back explicitly
      // to this project's database and warn, instead of landing on "test".
      // (Parse manually: `new URL()` rejects multi-host mongodb:// URIs,
      // because the comma-separated host list is not a valid web URL host.)
      const getDbNameFromUri = (connectionUri) => {
        const schemeEnd = connectionUri.indexOf("://");
        if (schemeEnd === -1) return "";
        const afterScheme = connectionUri.slice(schemeEnd + 3);
        const pathStart = afterScheme.indexOf("/");
        if (pathStart === -1) return "";
        const path = afterScheme.slice(pathStart + 1).split(/[?#]/)[0];
        try {
          return decodeURIComponent(path);
        } catch {
          return path;
        }
      };
      const dbNameFromUri = getDbNameFromUri(uri);

      // Bounded server selection so an unreachable cluster fails startup
      // in seconds instead of hanging on the driver's 30s default.
      const connectOptions = { serverSelectionTimeoutMS: 10000 };
      if (!dbNameFromUri) connectOptions.dbName = "krishihaat";

      const connection = await mongoose.connect(uri, connectOptions);

      if (!dbNameFromUri) {
        console.warn(
          "MONGODB_URI has no database name in its path. Defaulting to " +
            "'krishihaat'. Add /krishihaat to the URI path in .env."
        );
      }

      // Log the database Mongoose ACTUALLY selected (never a hardcoded name).
      const selectedDbName = connection.connection.name;
      console.log(
        `MongoDB connected: ${connection.connection.host}/${selectedDbName}`
      );
      return connection;
    } catch (error) {
      // Log a sanitized diagnosis (name/code/message with credentials
      // stripped), then THROW — the caller owns the exit/500 decision.
      console.error(
        `MongoDB connection failed (${error?.name || "Error"}${
          error?.code ? ` code=${error.code}` : ""
        }): ${sanitizeErrorMessage(error?.message)}`
      );
      throw error;
    }
  })();

  connectionPromise = promise;

  // Failed attempt: clear the cache (identity-checked, so a newer retry
  // is never clobbered) BEFORE awaiting callers observe the rejection.
  // This handler is attached before any caller can attach its own, so a
  // caller retrying from its catch block starts a fresh attempt.
  promise.catch(() => {
    if (connectionPromise === promise) connectionPromise = null;
  });

  return promise;
};

export default connectDB;
