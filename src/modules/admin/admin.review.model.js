import mongoose from "mongoose";

/**
 * Operator verification review record (one per operator).
 *
 * The Better Auth `user` record remains the source of truth for the
 * "approved" state via its boolean `isVerified` field — that is what
 * requireVerifiedOperator checks, and it is intentionally not changed
 * here. This collection only adds what a boolean cannot express:
 * an explicit rejected status, the rejection reason, and who reviewed
 * the operator and when.
 *
 * Derived verification status used by the Admin API:
 * - isVerified === true            -> "verified"
 * - review.status === "rejected"   -> "rejected"
 * - otherwise                      -> "pending"
 */
export const REVIEW_STATUSES = ["pending", "approved", "rejected"];

const operatorReviewSchema = new mongoose.Schema(
  {
    operatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },
    status: {
      type: String,
      enum: REVIEW_STATUSES,
      default: "pending",
    },
    // Required (by validation) when status is "rejected"; cleared on approve.
    reason: { type: String, default: "", trim: true, maxlength: 500 },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

const OperatorReview = mongoose.model("OperatorReview", operatorReviewSchema);

export default OperatorReview;
