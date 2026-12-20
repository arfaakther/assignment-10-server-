import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";
import { env } from "./config/env.js";
import { auth } from "./modules/auth/auth.js";
import apiLimiter from "./middleware/rateLimiter.js";
import errorHandler from "./middleware/errorHandler.js";
import notFound from "./middleware/notFound.js";
import apiRoutes from "./routes/index.js";

const app = express();

// Security headers
app.use(helmet());

// Allow requests from the frontend origin (with cookies support)
app.use(
  cors({
    origin: env.CLIENT_URL,
    credentials: true,
  })
);

// Rate limiting for all API routes (including /api/auth)
app.use("/api", apiLimiter);

// Better Auth handler — must be mounted BEFORE express.json() and the other
// body parsers, because they consume the request body Better Auth needs.
// Express 5 wildcard syntax: "*splat" (not the Express 4 "*").
// All auth endpoints live under /api/auth/* (sign-up, sign-in, session,
// /token, /jwks, Google callback, ...).
app.all("/api/auth/*splat", toNodeHandler(auth));

// Parse incoming request bodies and cookies (for our own API routes below)
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// API routes
app.use("/api", apiRoutes);

// Handle unknown routes, then any errors
app.use(notFound);
app.use(errorHandler);

export default app;
