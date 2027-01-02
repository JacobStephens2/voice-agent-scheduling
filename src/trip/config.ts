import { MONTHLY_TARGET_MICRO_USD_DEFAULT } from "../budget.js";

export interface TripLineSettings {
  readonly port: number;
  readonly webhookSecret: string;
  readonly apiKey: string;
  readonly staffToken: string;
  readonly plannerModule: string;
  readonly allowedCallerNumbers: readonly string[];
  readonly dataDir: string;
  readonly maxCallDurationMs: number;
  readonly warningLeadMs: number;
  readonly monthlyTargetMicroUsd: number;
}

/**
 * Reads the trip line's own settings. Returns undefined while the line is
 * off, which is the default. Every name starts with TRIP_ so the scheduling
 * line's settings can never start it.
 */
export function tripLineSettings(env: Readonly<Record<string, string | undefined>>): TripLineSettings | undefined {
  if (env.TRIP_LINE_ENABLED !== "true") {
    return undefined;
  }
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Environment variable ${name} is required.`);
    return value;
  };
  const positive = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a whole number above zero.`);
    return value;
  };
  const allowedCallerNumbers = required("TRIP_ALLOWED_CALLER_NUMBERS")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const maxCallDurationMs = positive("TRIP_MAX_CALL_DURATION_MS", 15 * 60 * 1000);
  const warningLeadMs = positive("TRIP_CALL_WARNING_MS", 90 * 1000);
  if (warningLeadMs >= maxCallDurationMs) {
    throw new Error("TRIP_CALL_WARNING_MS must be shorter than TRIP_MAX_CALL_DURATION_MS.");
  }
  return {
    port: positive("TRIP_PORT", 3532),
    webhookSecret: required("TRIP_XAI_WEBHOOK_SECRET"),
    apiKey: required("TRIP_XAI_API_KEY"),
    staffToken: required("TRIP_STAFF_TOKEN"),
    plannerModule: required("TRIP_PLANNER_MODULE"),
    allowedCallerNumbers,
    dataDir: required("TRIP_DATA_DIR"),
    maxCallDurationMs,
    warningLeadMs,
    monthlyTargetMicroUsd: positive("TRIP_MONTHLY_TARGET_MICRO_USD", MONTHLY_TARGET_MICRO_USD_DEFAULT),
  };
}
