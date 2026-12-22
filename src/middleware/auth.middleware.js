import mongoose from "mongoose";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { env } from "../config/env.js";

/**
 * Authentication / authorization middleware for our own API routes
 * (e.g. /api/crops), based on the Better Auth JWT plugin.
 *
 * How a request is authenticated:
 * 1. The client signs in with Better Auth (email/password or Google) and
 *    asks Better Auth for a JWT: GET /api/auth/token (session cookie).
 * 2. The client calls our APIs with:  Authorization: Bearer <JWT>
 * 3. `verifyJwt` below checks the JWT signature against the public keys
 *    Better Auth publishes at /api/auth/jwks (the documented approach
 *    for the JWT plugin), plus issuer, audience and expiry.
 * 4. `requireRole` then looks the user up in the existing Better Auth
 *    `user` collection and checks their CURRENT role in MongoDB.
 *
 * Security notes:
 * - The role inside the JWT is deliberately NOT trusted: roles can change
 *   after a token is issued, so the database value always wins.
 * - The browser session cookie alone is not accepted here — API routes
 *   require a verified Bearer JWT.
 * - Roles are never read from the request body or client headers.
 */

// Better Auth is configured with jwt() defaults (see modules/auth/auth.js):
// issuer and audience are both BETTER_AUTH_URL, signing algorithm EdDSA.
// The JWKS endpoint of this same backend provides the public keys.
const baseUrl = env.BETTER_AUTH_URL.replace(/\/+$/, "");
const JWKS = createRemoteJWKSet(new URL("/api/auth/jwks", baseUrl));

const send401 = (res, message) =>
  res.status(401).json({ success: false, message });

// Step 1: verify the Bearer JWT. On success, req.userId is set from the
// verified token's `sub` claim (the Better Auth user id).
export const verifyJwt = async (req, res, next) => {
  try {
    const [scheme, token] = (req.headers.authorization || "").split(" ");

    if (scheme !== "Bearer" || !token) {
      return send401(
        res,
        "Authentication required. Send your token as 'Authorization: Bearer <token>'."
      );
    }

    const { payload } = await jwtVerify(token, JWKS, {
      issuer: baseUrl,
      audience: baseUrl,
      algorithms: ["EdDSA"],
    });

    if (!payload.sub) {
      return send401(res, "Invalid token.");
    }

    req.userId = payload.sub;
    next();
  } catch {
    // Any verification failure (bad signature, expired, wrong
    // issuer/audience) gets the same generic answer — no details leak.
    return send401(res, "Invalid or expired token.");
  }
};

// Look up a user in the existing Better Auth `user` collection.
// Better Auth stores `_id` as an ObjectId; the string fallback is harmless.
const findUserById = async (id) => {
  const db = mongoose.connection.db;
  if (!db) {
    const error = new Error("Database is not available");
    error.statusCode = 500;
    throw error;
  }

  const projection = {
    projection: {
      _id: 1,
      email: 1,
      name: 1,
      role: 1,
      isVerified: 1,
      farmName: 1,
    },
  };
  const collection = db.collection("user");

  if (mongoose.Types.ObjectId.isValid(id)) {
    const user = await collection.findOne(
      { _id: new mongoose.Types.ObjectId(id) },
      projection
    );
    if (user) return user;
  }
  return collection.findOne({ _id: id }, projection);
};

// Step 2: check the user's actual (current) role in MongoDB.
// Usage: router.post("/crops", verifyJwt, requireRole("admin"), handler)
export const requireRole = (...allowedRoles) => async (req, res, next) => {
  try {
    if (!req.userId) {
      return send401(res, "Authentication required.");
    }

    const user = await findUserById(req.userId);
    if (!user) {
      return send401(res, "Authenticated user no longer exists.");
    }

    // Current role from the database — never from the token/body/headers.
    req.user = {
      id: String(user._id),
      email: user.email,
      name: user.name,
      role: user.role ?? "user",
      isVerified: user.isVerified ?? false,
      farmName: user.farmName ?? "",
    };

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden. This action requires role: ${allowedRoles.join(", ")}.`,
      });
    }

    next();
  } catch (error) {
    next(error);
  }
};

// Convenience for admin-only routes.
export const requireAdmin = requireRole("admin");

// Verified-operator gate (e.g. managing harvest batches): the caller must
// have role "operator" in MongoDB AND isVerified === true. Unverified
// operators get 403 and cannot act until an admin verifies them.
// (Runs after verifyJwt; reuses requireRole's fresh DB lookup.)
export const requireVerifiedOperator = (req, res, next) => {
  requireRole("operator")(req, res, (error) => {
    if (error) return next(error);
    if (!req.user.isVerified) {
      return res.status(403).json({
        success: false,
        message:
          "Forbidden. Only verified operators can perform this action.",
      });
    }
    next();
  });
};

// Buyer-or-verified-operator gate (e.g. the AI assistant): role "user"
// from MongoDB, OR role "operator" with isVerified === true. Admins and
// unverified operators get 403. (Same composition pattern as above.)
export const requireBuyerOrVerifiedOperator = (req, res, next) => {
  requireRole("user", "operator")(req, res, (error) => {
    if (error) return next(error);
    if (req.user.role === "operator" && !req.user.isVerified) {
      return res.status(403).json({
        success: false,
        message:
          "Forbidden. Only verified operators can perform this action.",
      });
    }
    next();
  });
};

export default verifyJwt;
