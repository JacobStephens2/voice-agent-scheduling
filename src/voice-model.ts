export const REQUIRED_MODEL = "grok-voice-3.0";
export const REQUIRED_REASONING_EFFORT = "high";

const MODEL_ALIASES = new Map([
  ["grok-voice-latest", REQUIRED_MODEL],
  [REQUIRED_MODEL, REQUIRED_MODEL],
]);

export function resolveVoiceModel(reported: unknown): string | undefined {
  return typeof reported === "string" ? MODEL_ALIASES.get(reported) : undefined;
}
