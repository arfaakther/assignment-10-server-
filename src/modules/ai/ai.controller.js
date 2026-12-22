import * as aiService from "./ai.service.js";
import { aiChatSchema, validateWith } from "./ai.validation.js";

/**
 * AI assistant HTTP handler (thin layer): validate the message/history,
 * delegate to the service (context retrieval + Gemini call). Identity
 * and role always come from req.user (verified JWT + MongoDB lookup);
 * the client can never supply them.
 */

// POST /api/ai/chat — buyer or verified operator (route middleware).
export const chatWithAssistant = async (req, res, next) => {
  try {
    const { message, history } = validateWith(aiChatSchema, req.body);
    const result = await aiService.askAssistant({ message, history }, req.user);

    res.status(200).json({
      success: true,
      message: "AI response generated successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};
