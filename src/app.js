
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

// CORS.
app.use(
  cors({
    origin: env.CLIENT_URL,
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

// Body parsers.
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Application API routes.
app.use("/api", apiRoutes);

// Not found and error handlers.
app.use(notFound);
app.use(errorHandler);

export default app;

