import mongoose from "mongoose";

/**
 * Crop model.
 *
 * A crop is a kind of produce that harvest batches can be created for
 * later (e.g. "Rice", "Wheat"). Crops are managed by admins; buyers only
 * ever see active ones through the public endpoint.
 *
 * Uses the ONE existing Mongoose connection — defining a model does not
 * create a new connection or a second database.
 */
const cropSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Crop name is required"],
      unique: true,
      trim: true,
    },
    category: {
      type: String,
      required: [true, "Crop category is required"],
      trim: true,
    },
    image: {
      type: String,
      required: [true, "Crop image is required"],
      trim: true,
    },
    season: {
      type: String,
      required: [true, "Crop season is required"],
      trim: true,
    },
    description: {
      type: String,
      required: [true, "Crop description is required"],
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  { versionKey: false }
);

// Common lookups: listing/filtering by category and by active status.
cropSchema.index({ category: 1 });
cropSchema.index({ isActive: 1 });

const Crop = mongoose.model("Crop", cropSchema);

export default Crop;
