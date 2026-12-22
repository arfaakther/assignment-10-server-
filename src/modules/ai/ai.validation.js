import { z } from "zod";
import { validateWith } from "../crops/crop.validation.js";

/**
 * Input validation for the AI assistant (existing Zod setup).
 * The client sends only the question and optional conversation
 * history. Role/identity are never accepted — they always come from
 * the verified JWT + MongoDB lookup (req.user). History entries are
 * normalized here to Gemini roles ("user"/"model") with caps on count
 * and size so a client cannot flood the prompt.
 */

export { validateWith };

const historyEntrySchema = z
  .object({
    role: z.enum(["user", "assistant", "model"]),
    content: z.string().trim().min(1).max(1000).optional(),
    text: z.string().trim().min(1).max(1000).optional(),
  })
  .refine((entry) => entry.content || entry.text, {
    message: "History entry needs content or text",
  })
  .transform((entry) => ({
    role: entry.role === "assistant" ? "model" : entry.role,
    content: entry.content ?? entry.text,
  }));

// POST /api/ai/chat
export const aiChatSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, "Message is required")
    .max(2000, "Message is too long"),
  history: z.array(historyEntrySchema).max(10).optional().default([]),
});
