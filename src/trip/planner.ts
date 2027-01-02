import { pathToFileURL } from "node:url";
import type { ToolDefinition } from "../session.js";

/** What a person needs to finish a call: a plan the caller agreed to, or a call to return. */
export interface TripRecord {
  readonly kind: "plan" | "call_back";
  readonly callerName: string;
  readonly contact: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface TripReadback {
  /** Changes whenever anything in the plan changes. */
  readonly version: string;
  /** The sentence the agent must say. */
  readonly text: string;
  /** Each must be heard in the agent's speech before the caller's yes counts. */
  readonly facts: readonly string[];
}

/** One caller's trip. Every date, place and price comes from here, never from the voice model. */
export interface TripPlannerCall {
  execute(name: string, args: Readonly<Record<string, unknown>>): unknown;
  readback(): TripReadback | undefined;
  readbackHeard(version: string): void;
  /** The caller talked over the readback, so it must be said again. */
  readbackCut(): void;
  callerSaid(words: string): void;
  /** True while the next answer is the caller's name or number. */
  awaitingContact(): boolean;
  /** Whether these words clearly say yes and take nothing back. */
  agrees(words: string): boolean;
  /** `words` is what the caller said since being asked to save. Empty words never agree. */
  confirm(words: string): unknown;
  /** Dollar amounts the agent may say now. */
  amounts(): readonly number[];
  price(): number | undefined;
  record(): TripRecord | undefined;
}

export interface TripPlanner {
  readonly tools: readonly ToolDefinition[];
  instructions(options: { now: Date; maxMinutes: number }): string;
  openCall(options: { now: Date }): TripPlannerCall;
}

function isTripPlanner(value: unknown): value is TripPlanner {
  const planner = value as Partial<TripPlanner> | null;
  return (
    typeof planner === "object" &&
    planner !== null &&
    Array.isArray(planner.tools) &&
    typeof planner.instructions === "function" &&
    typeof planner.openCall === "function"
  );
}

/**
 * Loads the planner from a file outside this public repository. Its prices,
 * costs and trip plans are private to the business that runs the line.
 */
export async function loadTripPlanner(modulePath: string): Promise<TripPlanner> {
  const loaded = (await import(pathToFileURL(modulePath).href)) as { default?: unknown };
  if (!isTripPlanner(loaded.default)) {
    throw new Error("TRIP_PLANNER_MODULE does not export a trip planner as its default.");
  }
  return loaded.default;
}
