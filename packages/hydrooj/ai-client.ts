// Small, side-effect-free entry point for the shared server-side AI transport.
export { AiCallError, askAi, isAiConfigured } from './src/lib/aiClient';
export type { AiConfig, AiErrorCode, AiJsonRequest, AiJsonResult } from './src/lib/aiClient';
