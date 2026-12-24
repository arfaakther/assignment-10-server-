import { env } from "../../config/env.js";

/**
 * ImgBB image hosting (backend only).
 *
 * - The ImgBB API key is read from env.IMGBB_API_KEY and is only ever
 *   sent to api.imgbb.com. It is never logged, returned to the client,
 *   or exposed in frontend code.
 * - The client sends the selected file as base64; the real image type
 *   is detected from the file's magic bytes below (never trusted from
 *   the client-declared MIME type or file name).
 * - Only the direct image URL is returned; the frontend then saves it
 *   through the existing crop/batch APIs (unchanged `image` fields).
 * - Provider failures surface as a generic 502 — raw ImgBB errors and
 *   the request URL (which contains the key) never leak.
 */

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB, decoded.

const DATA_URL_PREFIX = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i;

// Detect the real image type from magic bytes (file signature).
const detectImageMime = (buffer) => {
  if (!buffer || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: "GIF8"
  if (
    buffer[0] === 0x47 && // G
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x38 // 8
  ) {
    return "image/gif";
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
};

// Decode a base64 string (raw or data URL) into a Buffer, with the
// size limit applied to the decoded bytes.
const decodeImage = (imageBase64) => {
  const base64 = String(imageBase64).replace(DATA_URL_PREFIX, "").trim();
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length) {
    throw httpError(400, "Please upload a valid image file (PNG, JPEG, GIF, or WebP)");
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw httpError(413, "Image is too large. Please choose an image up to 5 MB");
  }
  return buffer;
};

/**
 * Upload one decoded image buffer to ImgBB and return its direct URL.
 * Returns { url } — the same direct-link value the existing crop/batch
 * `image` fields already store.
 */
export const uploadImageToImgbb = async ({ buffer, name }) => {
  if (!env.IMGBB_API_KEY) {
    throw httpError(503, "Image upload is not configured on the server");
  }

  const mime = detectImageMime(buffer);
  if (!mime) {
    throw httpError(400, "Please upload a valid image file (PNG, JPEG, GIF, or WebP)");
  }

  const form = new FormData();
  form.append(
    "image",
    new Blob([buffer], { type: mime }),
    name ? `${name}` : "image"
  );
  if (name) form.append("name", name);

  let response;
  try {
    response = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.IMGBB_API_KEY)}`,
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(30000),
      }
    );
  } catch (error) {
    // Timeout/network failure. Log only the safe error name — never
    // the request URL (it contains the API key) or the image content.
    console.error(
      `ImgBB upload failed before response: name=${error?.name || "Error"}`
    );
    throw httpError(502, "Image upload failed. Please try again");
  }

  let data;
  try {
    data = await response.json();
  } catch {
    console.error(
      `ImgBB returned a non-JSON response: httpStatus=${response.status}`
    );
    throw httpError(502, "Image upload failed. Please try again");
  }

  const url = data?.data?.url;
  if (!response.ok || data?.success !== true || typeof url !== "string" || !url) {
    // Safe diagnostics: HTTP status only — the URL (with key) and the
    // raw provider payload are never logged or returned.
    console.error(`ImgBB upload rejected: httpStatus=${response.status}`);
    throw httpError(502, "Image upload failed. Please try again");
  }

  return { url };
};

/** Decode + validate the request payload, then upload to ImgBB. */
export const uploadBase64Image = async ({ imageBase64, name }) => {
  const buffer = decodeImage(imageBase64);
  return uploadImageToImgbb({ buffer, name });
};
