import dotenv from "dotenv";
import { z } from "zod";

// Load variables from the .env file into process.env
dotenv.config({ quiet: true });

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().max(65535).default(5000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  // Frontend (Next.js) origin allowed by CORS. Trailing slashes are
  // stripped so "https://example.com" and "https://example.com/" are
  // treated as the same origin by CORS/trustedOrigins checks.
  CLIENT_URL: z
    .url()
    .default("http://localhost:3000")
    .transform((value) => value.replace(/\/+$/, "")),
  // Frontend origin used to build buyer redirects after payment
  // callbacks (success/fail/cancel pages). Validated as a URL at
  // startup; kept separate from CLIENT_URL (CORS) and BETTER_AUTH_URL
  // (this backend's own public URL). In production set this to the
  // deployed frontend origin, e.g. https://your-shop.example.com.
  FRONTEND_URL: z
    .url()
    .default("http://localhost:3000")
    .transform((value) => value.replace(/\/+$/, "")),
  // Required in every environment: the backend must never start
  // (or report healthy) without its database. Scheme-checked here;
  // reachability is proven by connectDB before listening.
  MONGODB_URI: z
    .string()
    .trim()
    .min(1, "MONGODB_URI is required")
    .refine(
      (value) => value.startsWith("mongodb://") || value.startsWith("mongodb+srv://"),
      "MONGODB_URI must start with mongodb:// or mongodb+srv://"
    ),
  // Better Auth settings (see src/modules/auth/auth.js).
  // BETTER_AUTH_SECRET signs sessions/cookies — generate a long random
  // value locally (e.g. `openssl rand -base64 32`) and keep it only in .env.
  // It may stay empty in early development (Better Auth warns and falls back),
  // but production refuses to start without a secret of at least 32 chars.
  BETTER_AUTH_SECRET: z.string().trim().default(""),
  // Public base URL of this backend. Better Auth uses it for OAuth
  // callbacks and as the JWT issuer/audience.
  // Public auth origin. In the same-origin proxy setup this is the
  // FRONTEND origin in production (https://krishihaat-bd.vercel.app),
  // because the frontend rewrites /api/auth/* to this backend and
  // Better Auth builds the Google redirect_uri from this value:
  //   <BETTER_AUTH_URL>/api/auth/callback/google
  // Locally use the Next.js origin (http://localhost:3000).
  BETTER_AUTH_URL: z
    .url()
    .default("http://localhost:3000")
    .transform((value) => value.replace(/\/+$/, "")),
  // Google OAuth credentials. Empty until you create them in Google Cloud
  // Console; Google sign-in stays disabled while either value is empty.
  GOOGLE_CLIENT_ID: z.string().trim().default(""),
  GOOGLE_CLIENT_SECRET: z.string().trim().default(""),
  // ImgBB image hosting (backend only — never expose to the frontend).
  // Get a free key at https://api.imgbb.com. Optional at startup like
  // Gemini: while empty the backend runs normally and the image upload
  // endpoint returns a clear "not configured" error instead.
  IMGBB_API_KEY: z.string().trim().default(""),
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
  // Log only path + message per issue — never the offending VALUES
  // (a malformed secret/URI must not end up in logs).
  console.error("Invalid environment variables:");
  for (const issue of parsedEnv.error.issues) {
    console.error(`- ${issue.path.join(".") || "env"}: ${issue.message}`);
  }
  throw new Error("Invalid environment variables. Check your .env file.");
}

export const env = parsedEnv.data;

// Production hardening. A missing/short auth secret would make
// sessions forgeable or unstable, so production refuses to start
// without a proper one. Public URLs must be https so cookies/tokens
// and payment callbacks never travel in cleartext. (Never print
// secret VALUES in any of these messages.)
// Vercel sets VERCEL_ENV=production on production deployments even when
// NODE_ENV is not customized in the dashboard, so treat either signal
// as production — otherwise a missing secret or http:// URL would pass
// silently in production.
const isProduction =
  env.NODE_ENV === "production" ||
  process.env.VERCEL_ENV === "production";

if (isProduction) {
  if (env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET must be set to a random value of at least 32 characters in production."
    );
  }
  for (const [name, value] of [
    ["BETTER_AUTH_URL", env.BETTER_AUTH_URL],
    ["FRONTEND_URL", env.FRONTEND_URL],
    ["CLIENT_URL", env.CLIENT_URL],
  ]) {
    if (!value.startsWith("https://")) {
      throw new Error(`${name} must use https:// in production`);
    }
  }
}

// Live SSLCommerz mode must be complete; sandbox/empty stays allowed
// (initiation then returns a clear config error at runtime instead).
if (env.SSLCOMMERZ_IS_LIVE) {
  const missingLiveSettings = [
    env.SSLCOMMERZ_STORE_ID,
    env.SSLCOMMERZ_STORE_PASSWORD,
    env.SSLCOMMERZ_SUCCESS_URL,
    env.SSLCOMMERZ_FAIL_URL,
    env.SSLCOMMERZ_CANCEL_URL,
  ].some((value) => !value);
  if (missingLiveSettings) {
    throw new Error(
      "SSLCommerz live mode requires store credentials and success/fail/cancel callback URLs to be configured."
    );
  }
  for (const [name, value] of [
    ["SSLCOMMERZ_SUCCESS_URL", env.SSLCOMMERZ_SUCCESS_URL],
    ["SSLCOMMERZ_FAIL_URL", env.SSLCOMMERZ_FAIL_URL],
    ["SSLCOMMERZ_CANCEL_URL", env.SSLCOMMERZ_CANCEL_URL],
  ]) {
    if (!value.startsWith("https://")) {
      throw new Error(`${name} must use https:// in live mode`);
    }
  }
}
