import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { appendJsonl, loadJsonl, rewriteJsonl } from "./jsonl.js";
import { DIRECT_SIP_MICRO_USD_PER_MINUTE, estimateCallCostMicroUsd } from "./budget.js";
import { COORDINATOR_ERROR_MESSAGE, type SessionOutcome } from "./session.js";

export const DIRECT_SIP_ROUTE = "direct_sip";
export const OPERATIONAL_RECORDS_FILE = "operational-records.jsonl";
/** Pre-maintenance filename; still read so existing data directories keep their records. */
const LEGACY_OPERATIONAL_RECORDS_FILE = "smoke-evidence.jsonl";
const OPERATIONAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REPORTED_MODEL_LENGTH = 64;
// Requiring a letter keeps bare phone numbers out of model metadata.
const PROVIDER_MODEL_ID = /^(?=.*[A-Za-z])[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

export const OPERATIONAL_ERROR_CATEGORIES = [
  "duration_limit_reached",
  "provider_error",
  "model_mismatch",
  "websocket_failed",
  "tool_failed",
  "coordinator_error",
  "call_end_unconfirmed",
] as const;

export type OperationalErrorCategory = (typeof OPERATIONAL_ERROR_CATEGORIES)[number];

export interface StructuredCallEvidence {
  readonly callId: string;
  readonly connectionRoute: typeof DIRECT_SIP_ROUTE;
  readonly callerNumberMasked: string;
  readonly calledNumber: string;
  readonly status: "completed" | "failed";
  readonly durationMs: number;
  readonly modelVerified?: string;
  readonly modelReported?: string;
  readonly reasoningVerified?: string;
  readonly toolRoundTrips: number;
  readonly estimatedCostMicroUsd: number;
  readonly durationWarningSent?: boolean;
  readonly error?: OperationalErrorCategory;
  readonly recordedAt: string;
}

export interface CallEvidenceContext {
  readonly callId: string;
  readonly callerNumber: string;
  readonly calledNumber: string;
}

export interface CallEvidence {
  record(
    outcome: SessionOutcome,
    context: CallEvidenceContext,
    estimatedCost?: { readonly estimatedCostMicroUsd?: number },
  ): void;
  list(): readonly StructuredCallEvidence[];
  compact(now: Date): { removed: number; kept: number };
}

function latestByCall(rows: readonly StructuredCallEvidence[]) {
  return new Map(rows.map((row) => [row.callId, row]));
}

/** Owns the records and latest-per-call view of Scheduling call evidence. */
export function createCallEvidence(options: {
  readonly dataDir?: string;
  readonly perMinuteMicroUsd?: number;
  readonly now?: () => Date;
} = {}): CallEvidence {
  const dataDir = options.dataDir;
  const perMinuteMicroUsd = options.perMinuteMicroUsd ?? DIRECT_SIP_MICRO_USD_PER_MINUTE;
  const now = options.now ?? (() => new Date());
  let rows = dataDir ? loadEvidence(dataDir) : [];
  let latest = latestByCall(rows);

  return {
    record(
      outcome: SessionOutcome,
      context: CallEvidenceContext,
      estimatedCost?: { readonly estimatedCostMicroUsd?: number },
    ): void {
      const error = boundedErrorCategory(outcome.error);
      const reported = typeof outcome.modelReported === "string" ? outcome.modelReported : undefined;
      const bounded = reported?.slice(0, MAX_REPORTED_MODEL_LENGTH);
      // The stored value must pass the same guard as the reported one,
      // or bounding could leave a bare number behind.
      const modelReported = reported !== undefined && bounded !== undefined
        && PROVIDER_MODEL_ID.test(reported) && PROVIDER_MODEL_ID.test(bounded)
        ? bounded
        : undefined;
      const suppliedCost = estimatedCost?.estimatedCostMicroUsd;
      const estimatedCostMicroUsd = typeof suppliedCost === "number"
        && Number.isFinite(suppliedCost)
        && suppliedCost >= 0
        ? Math.round(suppliedCost)
        : estimateCallCostMicroUsd(outcome.durationMs, perMinuteMicroUsd);
      const record: StructuredCallEvidence = {
        callId: context.callId,
        connectionRoute: DIRECT_SIP_ROUTE,
        callerNumberMasked: maskPhoneNumber(context.callerNumber),
        calledNumber: context.calledNumber,
        status: outcome.status,
        durationMs: outcome.durationMs,
        modelVerified: outcome.modelVerified,
        ...(modelReported === undefined ? {} : { modelReported }),
        reasoningVerified: outcome.reasoningVerified,
        toolRoundTrips: outcome.toolRoundTrips,
        estimatedCostMicroUsd,
        durationWarningSent: outcome.durationWarningSent,
        ...(error ? { error } : {}),
        recordedAt: now().toISOString(),
      };
      if (dataDir) {
        persistEvidence(dataDir, record);
      }
      rows.push(record);
      latest.set(record.callId, record);
    },
    list(): readonly StructuredCallEvidence[] {
      return [...latest.values()].map((row) => ({ ...row }));
    },
    compact(now: Date) {
      const physicalRows = dataDir ? loadEvidence(dataDir) : rows;
      const kept = physicalRows.filter((row) => isRetainedOperationalRecord(row, now));
      if (dataDir) {
        replaceEvidence(dataDir, kept);
      }
      rows = kept;
      latest = latestByCall(rows);
      return { removed: physicalRows.length - kept.length, kept: kept.length };
    },
  };
}

function maskPhoneNumber(number: string): string {
  const digits = number.replace(/\D/g, "");
  if (digits.length < 8) {
    return "***";
  }
  const lastFour = digits.slice(-4);
  const country = digits.slice(0, Math.max(1, digits.length - 10));
  return `+${country}***${lastFour}`;
}

function evidenceFile(dataDir: string): string {
  return join(dataDir, OPERATIONAL_RECORDS_FILE);
}

function legacyEvidenceFile(dataDir: string): string {
  return join(dataDir, LEGACY_OPERATIONAL_RECORDS_FILE);
}

function persistEvidence(dataDir: string, evidence: StructuredCallEvidence): void {
  appendJsonl(evidenceFile(dataDir), evidence, 0o600);
}

function loadEvidence(dataDir: string): StructuredCallEvidence[] {
  const current = loadJsonl<StructuredCallEvidence>(evidenceFile(dataDir));
  const legacy = loadJsonl<StructuredCallEvidence>(legacyEvidenceFile(dataDir));
  if (legacy.length === 0) {
    return current;
  }
  return [...legacy, ...current];
}

function replaceEvidence(
  dataDir: string,
  records: readonly StructuredCallEvidence[],
): void {
  rewriteJsonl(evidenceFile(dataDir), records, 0o600);
  const legacyPath = legacyEvidenceFile(dataDir);
  if (existsSync(legacyPath)) {
    unlinkSync(legacyPath);
  }
}

function isRetainedOperationalRecord(
  record: StructuredCallEvidence,
  now: Date,
): boolean {
  const recorded = Date.parse(record.recordedAt);
  if (Number.isNaN(recorded)) {
    return false;
  }
  return now.getTime() - recorded <= OPERATIONAL_RETENTION_MS;
}

/** Map session/provider failure text to a closed set of operational categories. */
function boundedErrorCategory(error: string | undefined): OperationalErrorCategory | undefined {
  if (!error) {
    return undefined;
  }
  if (error === "duration_limit_reached") {
    return "duration_limit_reached";
  }
  if (error.startsWith("Expected model")) {
    return "model_mismatch";
  }
  if (error.startsWith("Failed to connect websocket") || error.startsWith("WebSocket error")) {
    return "websocket_failed";
  }
  if (error === "Scheduling tool failed") {
    return "tool_failed";
  }
  if (error.startsWith(COORDINATOR_ERROR_MESSAGE)) {
    return "coordinator_error";
  }
  if (error === "call_end_unconfirmed") {
    return "call_end_unconfirmed";
  }
  return "provider_error";
}
