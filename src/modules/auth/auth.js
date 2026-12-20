import mongoose from "mongoose";
import { MongoServerSelectionError } from "mongodb";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { env } from "../../config/env.js";

/**
 * CropShop authentication (Better Auth).
 *
 * One Better Auth instance for the whole backend:
 * - Email/password sign-up and sign-in (passwords are hashed by Better Auth
 *   with scrypt and stored in its `account` collection — never by our code).
 * - Google OAuth, enabled automatically once GOOGLE_CLIENT_ID and
 *   GOOGLE_CLIENT_SECRET are set in .env.
 * - JWT plugin: short-lived JWTs for other backend services, verified via
 *   the JWKS endpoint (/api/auth/jwks). This is separate from the normal
 *   browser session cookie — see the session note below.
 *
 * Database: this reuses the ONE existing Mongoose connection created in
 * src/config/database.js (connectDB). No second MongoClient is created.
 */

// ---------------------------------------------------------------------------
// Reusing the existing Mongoose connection (no duplicate connection)
// ---------------------------------------------------------------------------
// server.js imports this file (via app.js) BEFORE it calls connectDB(), so
// `mongoose.connection.db` may still be undefined at import time. The two
// small objects below solve that without opening a new connection:
// - `lazyDb` forwards every call to the real Mongoose `Db` object once
//   Mongoose has connected. Before that, collection calls fail with a
//   "server selection" error, which the Mongo adapter treats as temporary
//   and retries on the next operation (this is how it creates its indexes).
// - `lazyClient` forwards transaction calls to Mongoose's existing MongoDB
//   client (same connection pool). MongoDB Atlas is a replica set, so
//   passing the client enables transactions, as the adapter docs recommend.
//   On a standalone local MongoDB (no transactions) you can instead pass
//   no client: mongodbAdapter(lazyDb, { transaction: false }) style config.

const notReadyCollection = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === "createIndex") {
        // Transient error type so the adapter retries index creation later.
        return async () => {
          throw new MongoServerSelectionError(
            "MongoDB is not connected yet (index will be retried)",
            { error: new Error("MongoDB not connected yet") }
          );
        };
      }
      return async () => {
        throw new Error(
          "MongoDB is not connected yet. Start the server so connectDB() runs, then retry."
        );
      };
    },
  }
);

const lazyDb = new Proxy(
  {},
  {
    get(_target, prop) {
      const db = mongoose.connection.db;
      if (!db) {
        if (prop === "collection") return () => notReadyCollection;
        return undefined;
      }
      const value = db[prop];
      return typeof value === "function" ? value.bind(db) : value;
    },
  }
);

const getMongooseClient = () => {
  const client = mongoose.connection.getClient();
  if (!client) {
    throw new Error(
      "MongoDB is not connected yet. Start the server so connectDB() runs, then retry."
    );
  }
  return client;
};

const lazyClient = {
  startSession: (...args) => getMongooseClient().startSession(...args),
  db: (...args) => getMongooseClient().db(...args),
};

// ---------------------------------------------------------------------------
// Google (ready for credentials, disabled until they are provided)
// ---------------------------------------------------------------------------
// Add GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET to .env and Google sign-in
// turns on automatically. In Google Cloud Console the authorized redirect
// URI must be: <BETTER_AUTH_URL>/api/auth/callback/google
const hasGoogleCredentials = Boolean(
  env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
);

// Only the frontend origin (plus this backend's own URL) may call the auth
// endpoints with cookies. CLIENT_URL comes from .env, never from a request.
const trustedOrigins = [
  ...new Set([env.CLIENT_URL, env.BETTER_AUTH_URL].filter(Boolean)),
];

// Who is allowed to register with which role?
const PUBLIC_ROLES = ["user", "operator"]; // "admin" is never public

export const auth = betterAuth({
  appName: "CropShop",

  // Public URL of this backend (http://localhost:5000 in development).
  // Also used as the OAuth callback base and the JWT issuer/audience.
  baseURL: env.BETTER_AUTH_URL,

  // Signs session cookies and tokens. Comes from .env only — never commit it
  // and never send it to the frontend.
  secret: env.BETTER_AUTH_SECRET || undefined,

  trustedOrigins,

  // Better Auth stores users/sessions/accounts in the same MongoDB database
  // as Mongoose, in its own collections: user, session, account,
  // verification, jwks.
  database: mongodbAdapter(lazyDb, { client: lazyClient }),

  emailAndPassword: {
    enabled: true,
    // Password rules enforced by Better Auth on sign-up / change / reset.
    minPasswordLength: 6,
    maxPasswordLength: 128,
    // Signing in is not blocked pending email verification, because no
    // email-sending service is configured yet. Turn on
    // `requireEmailVerification` together with a real mailer later.
    revokeSessionsOnPasswordReset: true,
  },

  // Google OAuth. Empty object = provider disabled (no fake credentials).
  socialProviders: hasGoogleCredentials
    ? {
        google: {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
        },
      }
    : {},

  // Extra user fields stored on every Better Auth user record.
  user: {
    additionalFields: {
      // Accepted at sign-up so a visitor can register as an "operator",
      // but the database hooks below make sure "admin" can never be
      // self-assigned and later role changes need an admin.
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
      // Server-owned: clients can never submit this (input: false).
      // Only an admin verification step (future admin API code, running on
      // the server) may set it to true. Operators must stay unverified
      // until an admin verifies them.
      isVerified: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
    },
  },

  // Browser session: an opaque server-side session token in an httpOnly
  // cookie (`session_token`), stored in the `session` collection.
  // The JWT plugin below is separate: /api/auth/token mints a short-lived
  // JWT for other backend services, verified against /api/auth/jwks.
  // Do not mix the two up.
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // refresh expiry at most once a day
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60, // trust the signed cache cookie for 5 minutes
    },
  },

  // Server-side safety net for role / verification fields.
  // These hooks run inside Better Auth right before it writes a user, so
  // they apply to email sign-up, Google sign-up and profile updates alike —
  // whatever the client sent is corrected here, never trusted.
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          return {
            data: {
              // Respect a requested "operator" registration, downgrade
              // everything else (including "admin") to a plain "user".
              role: PUBLIC_ROLES.includes(user.role) ? user.role : "user",
              // Nobody starts out verified — an admin verifies operators.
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

          // The signed-in user making this request, if any.
          // context.context.session is { session, user } for the caller.
          const actor = context?.context?.session?.user;

          // Admins may change roles / verification for other users.
          if (actor?.role === "admin") return;

          // No signed-in admin context (e.g. plain server-side code):
          // refuse privileged changes through this path.
          if (!actor) return false;

          // A non-admin editing themselves: put their current values back
          // so the attempt changes nothing, while other profile fields
          // in the same request still save normally.
          return {
            data: {
              ...(touchesRole ? { role: actor.role ?? "user" } : {}),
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
    // JWT plugin: GET /api/auth/token (needs a session) mints a JWT,
    // GET /api/auth/jwks exposes the public keys other backend services
    // use to verify it. Keys are generated and stored by Better Auth.
    jwt(),
  ],
});

export default auth;
