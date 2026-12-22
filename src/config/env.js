import dotenv from "dotenv";
import { z } from "zod";

// Load variables from the .env file into process.env
dotenv.config({ quiet: true });

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(5000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  // Frontend (Next.js) origin allowed by CORS
  CLIENT_URL: z.url().default("http://localhost:3000"),
  // Frontend origin used to build buyer redirects after payment
  // callbacks (success/fail/cancel pages). Validated as a URL at
  // startup; kept separate from CLIENT_URL (CORS) and BETTER_AUTH_URL
  // (this backend's own public URL). In production set this to the
  // deployed frontend origin, e.g. https://your-shop.example.com.
  FRONTEND_URL: z.url().default("http://localhost:3000"),
  // Leave empty until you add your real MongoDB connection string.
  // Empty is allowed for now so the health check can still run.
  MONGODB_URI: z.string().trim().default(""),
  // Better Auth settings (see src/modules/auth/auth.js).
  // BETTER_AUTH_SECRET signs sessions/cookies — generate a long random
  // value locally (e.g. `openssl rand -base64 32`) and keep it only in .env.
  // It may stay empty in early development (Better Auth warns and falls back),
  // but production refuses to start without a secret of at least 32 chars.
  BETTER_AUTH_SECRET: z.string().trim().default(""),
  // Public base URL of this backend. Better Auth uses it for OAuth
  // callbacks and as the JWT issuer/audience.
  BETTER_AUTH_URL: z.url().default("http://localhost:5000"),
  // Google OAuth credentials. Empty until you create them in Google Cloud
  // Console; Google sign-in stays disabled while either value is empty.
  GOOGLE_CLIENT_ID: z.string().trim().default(""),
  GOOGLE_CLIENT_SECRET: z.string().trim().default(""),
  // SSLCommerz payment gateway. All optional at startup: while the store
  // credentials or callback URLs are empty, the backend still runs and
  // payment initiation returns a clear "not configured" error instead.
  // SSLCOMMERZ_IS_LIVE must be exactly "true" or "false" (default sandbox).
  SSLCOMMERZ_STORE_ID: z.string().trim().default(""),
  SSLCOMMERZ_STORE_PASSWORD: z.string().trim().default(""),
  SSLCOMMERZ_IS_LIVE: z
    .string()
    .trim()
    .default("false")
    .transform((value) => value === "true"),
  SSLCOMMERZ_SUCCESS_URL: z.string().trim().default(""),
  SSLCOMMERZ_FAIL_URL: z.string().trim().default(""),
  SSLCOMMERZ_CANCEL_URL: z.string().trim().default(""),
  SSLCOMMERZ_IPN_URL: z.string().trim().default(""),
  // Gemini AI assistant. Optional at startup like payments: while the key
  // is empty the backend runs normally and the AI endpoint returns a
  // clear "not configured" error instead of crashing.
  GEMINI_API_KEY: z.string().trim().default(""),
  GEMINI_MODEL: z.string().trim().min(1).default("gemini-2.5-flash"),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  // Base URL override mainly for tests (mock Gemini server); leave unset
  // in production to use the official Google endpoint.
  GEMINI_API_BASE_URL: z
    .url()
    .default("https://generativelanguage.googleapis.com"),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error("Invalid environment variables:");
  console.error(parsedEnv.error.issues);
  throw new Error("Invalid environment variables. Check your .env file.");
}

export const env = parsedEnv.data;

// A missing/short auth secret would make sessions forgeable or unstable,
// so never start in production without a proper one. (Never print its value.)
if (env.NODE_ENV === "production" && env.BETTER_AUTH_SECRET.length < 32) {
  throw new Error(
    "BETTER_AUTH_SECRET must be set to a random value of at least 32 characters in production."
  );
}
