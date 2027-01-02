import { join } from "node:path";
import { appendJsonl, loadJsonl, rewriteJsonl } from "../jsonl.js";
import type { TripRecord } from "./planner.js";

export const TRIP_RECORDS_FILE = "trip-records.jsonl";
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export interface StoredTripRecord extends TripRecord {
  readonly callId: string;
  readonly savedAt: string;
  /** False when the caller's yes was reported by the voice model and not read from their words. */
  readonly yesChecked: boolean;
  /** True when the caller changed the trip after agreeing and did not agree again. */
  readonly changedAfterYes: boolean;
}

export interface TripRecords {
  save(record: StoredTripRecord): void;
  /** Newest first, one per call. */
  list(): readonly StoredTripRecord[];
}

/** Plans and call-backs waiting for a person. Holds the caller's name and contact, never speech. */
export function createTripRecords(options: { dataDir: string; now?: () => Date }): TripRecords {
  const path = join(options.dataDir, TRIP_RECORDS_FILE);
  const now = options.now ?? (() => new Date());
  const kept = () =>
    loadJsonl<StoredTripRecord>(path).filter(
      (row) => now().getTime() - Date.parse(row.savedAt) <= RETENTION_MS,
    );
  rewriteJsonl(path, kept(), 0o600);
  return {
    save(record) {
      appendJsonl(path, record, 0o600);
    },
    list() {
      const latest = new Map(kept().map((row) => [row.callId, row]));
      return [...latest.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    },
  };
}
