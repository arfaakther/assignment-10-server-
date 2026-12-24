
import mongoose from "mongoose";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { env } from "../../config/env.js";
import connectDB from "../../config/database.js";

// One Better Auth instance per active MongoDB connection.
export let auth = null;
let authPromise = null;

// If MongoDB disconnects, allow authentication to be initialized again
// using the next healthy connection.
mongoose.connection.on("disconnected", () => {
  if (mongoose.connection.readyState === 0) {
    auth = null;
    authPromise = null;
  }
});

const PUBLIC_ROLES = ["user", "operator"];

const hasGoogleCredentials = Boolean(
  env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
);

// Origins allowed to make credentialed auth requests (CSRF protection).
// Built from the environment so production, preview, and local origins
// stay correct without code edits — keep this in sync with the CORS
// allow-list in src/app.js (both come from CLIENT_URL / FRONTEND_URL).
// Better Auth automatically also trusts the BETTER_AUTH_URL origin.
//
// NOTE on BETTER_AUTH_URL in production: because the frontend proxies
// /api/auth/* to this backend server-side (same-origin auth), the public
// auth origin is the FRONTEND origin. So in Vercel set
// BETTER_AUTH_URL=https://krishihaat-bd.vercel.app and register this in
// Google Cloud Console as the OAuth redirect URI:
//   https://krishihaat-bd.vercel.app/api/auth/callback/google
// That is what makes the OAuth state/session cookies first-party.
const stripTrailingSlashes = (value) =>
  typeof value === "string" ? value.replace(/\/+$/, "") : value;

const trustedOrigins = [
  ...new Set(
    [
      env.CLIENT_URL,
      env.FRONTEND_URL,
      env.BETTER_AUTH_URL,
      "https://krishihaat-bd.vercel.app",
      "https://krishi-haat-virid.vercel.app",
      // Local Next.js dev server (only trusted outside production).
      env.NODE_ENV !== "production" ? "http://localhost:3000" : null,
    ]
      .filter(Boolean)
      .map(stripTrailingSlashes)
      .map((value) => {
        // trustedOrigins entries are origins (scheme + host), so drop
        // any path a full URL value might carry.
        try {
          return new URL(value).origin;
        } catch {
          return value;
        }
      })
  ),
];

// Initialize Better Auth only AFTER MongoDB is connected.
// Concurrent callers share the same initialization promise.
export const getAuth = () => {
  if (authPromise) return authPromise;

  const promise = (async () => {
    await connectDB(env.MONGODB_URI);

    const db = mongoose.connection.db;
    const client = mongoose.connection.getClient();

    if (!db || !client) {
      throw new Error(
        "MongoDB connection is not ready. Cannot initialize authentication."
      );
    }

    const instance = betterAuth({
      appName: "CropShop",

      baseURL: env.BETTER_AUTH_URL,

      secret: env.BETTER_AUTH_SECRET || undefined,

      trustedOrigins,

      // Reuse the existing Mongoose database and MongoClient.
      // No second MongoDB connection is created.
      database: mongodbAdapter(db, { client }),

      emailAndPassword: {
        enabled: true,
        minPasswordLength: 6,
        maxPasswordLength: 128,
        revokeSessionsOnPasswordReset: true,
      },

      socialProviders: hasGoogleCredentials
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          }
        : {},

      user: {
        additionalFields: {
          role: {
            type: ["user", "operator", "admin"],
            required: false,
            defaultValue: "user",
            input: true,
          },
          phone: { type: "string", required: false },
          district: { type: "string", required: false },
          address: { type: "string", required: false },
          farmName: { type: "string", required: false },
          isVerified: {
            type: "boolean",
            required: false,
            defaultValue: false,
            input: false,
          },
        },
      },

      session: {
        expiresIn: 60 * 60 * 24 * 7,
        updateAge: 60 * 60 * 24,
        cookieCache: {
          enabled: true,
          maxAge: 5 * 60,
        },
      },

      databaseHooks: {
        user: {
          create: {
            before: async (user) => {
              return {
                data: {
                  role: PUBLIC_ROLES.includes(user.role)
                    ? user.role
                    : "user",
                  isVerified: false,
                },
              };
            },
          },

          update: {
            before: async (data, context) => {
              const touchesRole = "role" in data;
              const touchesVerified = "isVerified" in data;

              if (!touchesRole && !touchesVerified) return;

              const actor = context?.context?.session?.user;

              // Admins may update roles and verification.
              if (actor?.role === "admin") return;

              // Reject privileged changes without an admin session.
              if (!actor) return false;

              // Restore the current user's existing protected values.
              return {
                data: {
                  ...(touchesRole
                    ? { role: actor.role ?? "user" }
                    : {}),
                  ...(touchesVerified
                    ? { isVerified: actor.isVerified ?? false }
                    : {}),
                },
              };
            },
          },
        },
      },

      plugins: [
        jwt(),
      ],
    });

    auth = instance;

    console.log("Better Auth initialized successfully.");

    return instance;
  })();

  authPromise = promise;

  // If initialization fails, clear the cached promise so a later
  // request can retry after MongoDB becomes available.
  promise.catch(() => {
    if (authPromise === promise) {
      authPromise = null;
      auth = null;
    }
  });

  return promise;
};

export default getAuth;
