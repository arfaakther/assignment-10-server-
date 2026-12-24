
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";
import { env } from "./config/env.js";
import connectDB from "./config/database.js";
import { getAuth } from "./modules/auth/auth.js";
import apiLimiter from "./middleware/rateLimiter.js";
import errorHandler from "./middleware/errorHandler.js";
import notFound from "./middleware/notFound.js";
import apiRoutes from "./routes/index.js";

const app = express();

// Vercel runs behind a trusted proxy.
// Locally, keep the default proxy setting.
if (process.env.VERCEL === "1") {
  app.set("trust proxy", 1);
}

// Initialize MongoDB and Better Auth before database-dependent routes.
// Every concurrent request shares the same connection and auth promises.
let initializationPromise = null;

const initializeApplication = () => {
  if (!initializationPromise) {
    const promise = (async () => {
      await connectDB(env.MONGODB_URI);
      await getAuth();
    })();

    initializationPromise = promise;

    promise.catch(() => {
      if (initializationPromise === promise) {
        initializationPromise = null;
      }
    });
  }

  return initializationPromise;
};

// Database/auth initialization middleware.
const ensureApplicationInitialized = async (req, res, next) => {
  try {
    await initializeApplication();
    next();
  } catch (error) {
    next(error);
  }
};

// Security headers.
app.use(helmet());

// CORS. Auth itself is same-origin in the browser (the frontend
// rewrites /api/auth/* here server-side), but the data APIs are called
// directly from the frontend origin with a Bearer JWT, so that origin
// must be allowed here with credentials. Accept both configured
// frontend origins (deduped, trailing slashes removed) so a single
// mis-set variable cannot silently break cross-origin calls.
const corsOrigins = [
  ...new Set(
    [env.CLIENT_URL, env.FRONTEND_URL]
      .filter(Boolean)
      .map((value) => value.replace(/\/+$/, ""))
  ),
];
app.use(
  cors({
    origin: corsOrigins,
    credentials: true,
  })
);

// Rate limiting for API routes.
app.use("/api", apiLimiter);

// Ensure MongoDB and Better Auth are ready before API requests.
// Health must remain accessible even when MongoDB is unavailable.
app.use("/api/health", (req, res, next) => {
  next();
});

// Initialize MongoDB and Better Auth for all other API requests.
app.use("/api", (req, res, next) => {
  if (req.path === "/health") {
    return next();
  }

  ensureApplicationInitialized(req, res, next);
});

// Better Auth must be mounted before body parsers.
app.all("/api/auth/*splat", async (req, res, next) => {
  try {
    const auth = await getAuth();
    return toNodeHandler(auth)(req, res);
  } catch (error) {
    next(error);
  }
});

// Body parsers. Image uploads carry the file as base64 JSON, which is
// larger than the default 100kb limit, so /api/uploads gets a scoped
// larger limit (8mb ≈ 6MB decoded; the service enforces a 5MB decoded
// image cap). This parser runs first for that path only; the global
// parsers below stay at their existing limits for everything else.
app.use("/api/uploads", express.json({ limit: "8mb" }));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Application API routes.
app.use("/api", apiRoutes);

// Not found and error handlers.
app.use(notFound);
app.use(errorHandler);

export default app;

