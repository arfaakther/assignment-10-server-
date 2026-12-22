import Batch from "../batches/batch.model.js";
import { env } from "../../config/env.js";

/**
 * Gemini AI harvest assistant logic (read-only).
 *
 * - Context comes ONLY from MongoDB (open batches for buyers, the
 *   operator's own batches for operators) and is embedded in the
 *   system instruction. The model is told to never invent prices,
 *   quantities, or availability beyond that data.
 * - The assistant can only answer questions. It has no tools, no
 *   database writes, and no way to place orders or take payments.
 * - The API key is sent only in the x-goog-api-key header to Google,
 *   is read from env, and is never logged or returned. Provider
 *   failures surface as a generic 502 — raw gateway errors never leak.
 */

const httpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const dateOnly = (date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(date);

// ---------------------------------------------------------------------------
// Context retrieval (real database data only)
// ---------------------------------------------------------------------------

const GENERAL_QUESTION_WORDS = [
  "available", "harvest", "harvests", "crop", "crops", "show", "list",
  "what", "any", "today", "buy", "order", "price", "prices",
  // Common question verbs — without these, "Give me available crop
  // list" was misread as a specific search for "give" and wrongly
  // reported no matching batches.
  "give", "tell", "find", "get", "see", "browse", "looking", "need",
  "want", "please", "show", "display",
];

const includesWholeWord = (text, word) =>
  new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`).test(text);

/**
 * Relevant open batches for a buyer's question: keyword matches on
 * title/crop/district/category first; a general availability question
 * falls back to the newest open batches; otherwise an explicitly
 * empty result (so the model must say nothing matching is available).
 */
const getBuyerBatchContext = async (message) => {
  // Only genuinely purchasable batches belong in the answer context:
  // open, with reservable stock (available minus reserved), and a
  // harvest date that has not passed (Dhaka calendar day, same rule
  // as order creation: harvest day itself is still orderable).
  const dhakaTodayStart = new Date(`${dateOnly(new Date())}T00:00:00+06:00`);
  const openBatches = await Batch.find({
    status: "open",
    availableKg: { $gt: 0 },
    harvestDate: { $gte: dhakaTodayStart },
  })
    .select("title cropName category district pricePerKg availableKg reservedKg minOrderKg harvestDate deliveryCharge")
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  const inStock = openBatches.filter(
    (b) => b.availableKg - (b.reservedKg ?? 0) > 0
  );

  if (!inStock.length) {
    return { batches: [], matched: false };
  }

  const words = message
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3);

  const matched = inStock.filter((batch) => {
    const haystack =
      `${batch.title} ${batch.cropName} ${batch.category} ${batch.district}`.toLowerCase();
    return words.some((word) => haystack.includes(word));
  });
  if (matched.length) {
    return { batches: matched.slice(0, 10), matched: true };
  }

  // General fallback ONLY when the question has no specific terms at
  // all ("what harvests are available?"). A specific question with no
  // match ("banana harvests?") must NOT fall back to unrelated
  // batches — it correctly reports no matching availability.
  const specificWords = words.filter(
    (word) => !GENERAL_QUESTION_WORDS.includes(word)
  );
  const lowerMessage = message.toLowerCase();
  const isGeneral =
    specificWords.length === 0 &&
    GENERAL_QUESTION_WORDS.some((word) => includesWholeWord(lowerMessage, word));
  if (isGeneral) {
    return { batches: inStock.slice(0, 10), matched: true };
  }

  return { batches: [], matched: false };
};

const formatBatchList = (batches) =>
  batches
    .map(
      (b, i) =>
        `${i + 1}. "${b.title}" — crop: ${b.cropName}, category: ${b.category}, district: ${b.district}, ` +
        `price: ${b.pricePerKg} BDT/kg, available: ${b.availableKg} kg, minimum order: ${b.minOrderKg} kg, ` +
        `harvest date: ${dateOnly(b.harvestDate)}, delivery charge: ${b.deliveryCharge} BDT`
    )
    .join("\n");

const buildSystemInstruction = async (message, user) => {
  if (user.role === "operator") {
    const ownBatches = await Batch.find({ operatorId: user.id })
      .select("title cropName pricePerKg totalKg availableKg district harvestDate status")
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    const context = ownBatches.length
      ? ownBatches
          .map(
            (b, i) =>
              `${i + 1}. "${b.title}" — crop: ${b.cropName}, district: ${b.district}, ` +
              `price: ${b.pricePerKg} BDT/kg, total: ${b.totalKg} kg, available: ${b.availableKg} kg, ` +
              `harvest date: ${dateOnly(b.harvestDate)}, status: ${b.status}`
          )
          .join("\n")
      : "(this operator has no batches yet)";

    return (
      "You are the KrishiHaat harvest assistant helping a farm OPERATOR (seller). " +
      "Help with practical things: writing attractive batch descriptions, pricing considerations, " +
      "harvest preparation, and communicating with buyers. Use the operator's own batch data below " +
      "when relevant; do not invent market prices — frame pricing advice as considerations, not facts. " +
      "You cannot change records, set prices, or transact anything; if asked, explain they can do it " +
      `in the operator dashboard.\n\nOPERATOR'S RECENT BATCHES (from database):\n${context}`
    );
  }

  // Buyer
  const { batches, matched } = await getBuyerBatchContext(message);
  const context = matched
    ? formatBatchList(batches)
    : "NO_MATCHING_OPEN_BATCHES";

  return (
    "You are the KrishiHaat harvest assistant helping a BUYER (customer) of farm harvest pre-orders. " +
    "Answer questions about available harvest batches using ONLY the batch data below: never invent " +
    "or guess batch availability, prices, quantities, dates, or delivery charges. If the data says " +
    "NO_MATCHING_OPEN_BATCHES, clearly say that no matching harvest is currently available and suggest " +
    "checking back later or browsing other crops. Prices are in BDT per kg. You cannot place orders " +
    "or take payments; direct buyers to complete purchases on the batch page.\n\n" +
    `CURRENT OPEN BATCHES (from database):\n${context}`
  );
};

// ---------------------------------------------------------------------------
// Gemini call (official REST API via native fetch — no SDK needed)
// ---------------------------------------------------------------------------

const generateReply = async (systemInstruction, history, message) => {
  if (!env.GEMINI_API_KEY) {
    throw httpError(503, "AI assistant is not configured on the server");
  }

  const contents = [
    ...history.map((entry) => ({
      role: entry.role,
      parts: [{ text: entry.content }],
    })),
    { role: "user", parts: [{ text: message }] },
  ];

  let response;
  try {
    response = await fetch(
      `${env.GEMINI_API_BASE_URL.replace(/\/+$/, "")}/v1beta/models/${encodeURIComponent(
        env.GEMINI_MODEL
      )}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Header auth (never in the URL, never logged).
          "x-goog-api-key": env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents,
          generationConfig: { temperature: 0.4, maxOutputTokens: 800 },
        }),
        signal: AbortSignal.timeout(env.GEMINI_TIMEOUT_MS),
      }
    );
  } catch (error) {
    // Timeout/network failure. Log only safe diagnostics (error name
    // distinguishes TimeoutError from other fetch failures) — never
    // the key, headers, or prompt contents.
    console.error(
      `Gemini request failed before response: name=${error?.name || "Error"} message=${String(error?.message || "").slice(0, 200)} model=${env.GEMINI_MODEL}`
    );
    throw httpError(502, "AI assistant is temporarily unavailable");
  }

  let data;
  try {
    data = await response.json();
  } catch {
    console.error(
      `Gemini returned non-JSON response: httpStatus=${response.status} model=${env.GEMINI_MODEL}`
    );
    throw httpError(502, "AI assistant is temporarily unavailable");
  }

  if (!response.ok) {
    // Safe provider diagnostics: HTTP status + Google's own error
    // code/status/message (truncated). Never the key or credentials.
    console.error(
      `Gemini request failed: httpStatus=${response.status} ` +
        `errorCode=${data?.error?.code ?? "n/a"} errorStatus=${data?.error?.status ?? "n/a"} ` +
        `errorMessage=${String(data?.error?.message || "").slice(0, 300)} model=${env.GEMINI_MODEL}`
    );
    throw httpError(502, "AI assistant is temporarily unavailable");
  }

  const reply = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text || "")
    .join("")
    .trim();
  if (!reply) {
    console.error(
      `Gemini returned empty reply: httpStatus=${response.status} finishReason=${data?.candidates?.[0]?.finishReason ?? "n/a"} promptFeedback=${JSON.stringify(data?.promptFeedback ?? null).slice(0, 200)} model=${env.GEMINI_MODEL}`
    );
    throw httpError(502, "AI assistant is temporarily unavailable");
  }
  return reply;
};

/** Answer one chat turn for an authenticated buyer or verified operator. */
export const askAssistant = async ({ message, history = [] }, user) => {
  let systemInstruction;
  try {
    systemInstruction = await buildSystemInstruction(message, user);
  } catch (error) {
    // Context (MongoDB) failure: log only safe identifiers — error
    // name/code, never connection strings or credentials — then let
    // the existing error handler produce the 500 response.
    console.error(
      `AI context retrieval failed: name=${error?.name || "Error"} code=${error?.code ?? "n/a"}`
    );
    throw error;
  }
  const reply = await generateReply(systemInstruction, history, message);
  return { reply, role: user.role };
};
