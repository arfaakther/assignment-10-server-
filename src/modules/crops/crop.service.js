import mongoose from "mongoose";
import Crop from "./crop.model.js";

/**
 * Crop business logic. Controllers handle HTTP (req/res); everything
 * that touches the database lives here so it can be reused and tested.
 *
 * Business rules enforced here (from AGENTS.md):
 * - Public listing only ever returns active crops.
 * - A crop that harvest batches reference must not be deleted;
 *   the admin is told to deactivate it instead (409 Conflict).
 */

// Turn user input into a safe MongoDB regex (search text is literal,
// not a pattern the client controls).
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

// Duplicate crop name (unique index) -> friendly 409, never a raw DB error.
const handleDuplicateName = (error) => {
  if (error?.code === 11000) {
    throw httpError(409, "A crop with this name already exists");
  }
  throw error;
};

// Runs a paginated crop query and shapes the result.
const paginatedQuery = async (filter, { page, limit }) => {
  const total = await Crop.countDocuments(filter);
  const crops = await Crop.find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();

  return {
    crops,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 0,
    },
  };
};

// Build the shared filter pieces (category + name search).
const buildFilter = ({ category, search }) => ({
  ...(category ? { category } : {}),
  ...(search ? { name: { $regex: escapeRegExp(search), $options: "i" } } : {}),
});

/**
 * Public list: active crops only. An `isActive` filter from the client
 * is never honoured here, so inactive crops cannot leak publicly.
 */
export const listPublicCrops = async (query) => {
  const filter = { isActive: true, ...buildFilter(query) };
  return paginatedQuery(filter, query);
};

/** Admin list: every crop, including inactive ones. */
export const listAllCrops = async (query) => {
  const filter = {
    ...buildFilter(query),
    ...(query.isActive !== undefined
      ? { isActive: query.isActive === "true" }
      : {}),
  };
  return paginatedQuery(filter, query);
};

/** Create a crop. `data` is already validated by Zod in the controller. */
export const createCrop = async (data) => {
  try {
    const crop = await Crop.create(data);
    return crop.toObject();
  } catch (error) {
    handleDuplicateName(error);
  }
};

/** Find one crop or throw 404. */
export const getCropById = async (id) => {
  const crop = await Crop.findById(id).lean();
  if (!crop) {
    throw httpError(404, "Crop not found");
  }
  return crop;
};

/** Update fields (including isActive) or throw 404. */
export const updateCrop = async (id, data) => {
  try {
    const crop = await Crop.findByIdAndUpdate(id, data, {
      new: true,
      runValidators: true,
      lean: true,
    });
    if (!crop) {
      throw httpError(404, "Crop not found");
    }
    return crop;
  } catch (error) {
    handleDuplicateName(error);
  }
};

/**
 * Delete guard: a crop used by harvest batches must not be deleted
 * (AGENTS.md rule 8) — the admin should deactivate it instead.
 *
 * No Batch model exists yet (the Batches module is a later task), and
 * this function must not invent a fake collection. Instead it checks
 * Mongoose's model registry: once the Batches module registers its
 * Batch model, this guard starts checking real batches automatically.
 * TODO(Batches): when that module is built, confirm the name of its
 * crop reference field (`crop` assumed below) and adjust if needed.
 */
const assertCropNotUsedByBatch = async (cropId) => {
  const Batch = mongoose.models.Batch;
  if (!Batch) return; // Batches module not built yet — nothing can reference crops.

  const referencingBatch = await Batch.exists({ crop: cropId });
  if (referencingBatch) {
    throw httpError(
      409,
      "This crop is used by one or more harvest batches and cannot be deleted. Deactivate it instead (PATCH with isActive: false)."
    );
  }
};

/** Delete a crop only when no batch references it. */
export const deleteCrop = async (id) => {
  await getCropById(id); // 404 if it does not exist
  await assertCropNotUsedByBatch(id);
  await Crop.findByIdAndDelete(id);
  return { id };
};
