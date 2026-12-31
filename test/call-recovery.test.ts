import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppointmentLedger, type AppointmentLedger } from "../src/calendar/appointment-ledger.js";
import { OPERATIONAL_RECORDS_FILE, createCallEvidence, type CallEvidence } from "../src/evidence.js";
import { BUDGET_LEDGER_FILE, type BudgetSnapshot } from "../src/budget.js";
import { createCallRecovery } from "../src/recovery.js";
import type { SessionOutcome } from "../src/session.js";

const NOW = new Date("2026-11-15T15:00:00.000Z");
const directories: string[] = [];

function storage() {
  const dataDir = mkdtempSync(join(tmpdir(), "scheduling-call-recovery-"));
  directories.push(dataDir);
  return {
    dataDir,
    ledger: createAppointmentLedger({ dataDir }),
    evidence: createCallEvidence({ dataDir, now: () => new Date("2026-09-01T14:00:00.000Z") }),
    budget: { now: () => NOW },
  };
}

function appointment(ledger: AppointmentLedger, status: "pending" | "failed" = "pending") {
  return ledger.record({
    operationId: `op-${status}`,
    eventId: `event-${status}`,
    callId: "call-interrupted",
    proposalId: "proposal-interrupted",
    calendarId: "primary",
    startUtc: "2026-09-01T14:00:00.000Z",
    status,
    recordedAt: "2026-09-01T14:00:00.000Z",
  });
}

function oldEvidence(evidence: CallEvidence) {
  evidence.record(outcome("call-old"), allocation("call-old"));
}

function allocation(callId: string, release = () => {}) {
  return {
    admitted: true as const,
    callId,
    callerNumber: "+15551239876",
    calledNumber: "+18005550199",
    release,
  };
}

function outcome(callId: string, hangupSucceeded = true): SessionOutcome {
  return {
    callId,
    status: "completed",
    durationMs: 60_000,
    toolRoundTrips: 1,
    durationWarningSent: false,
    hangupSucceeded,
  };
}

function pendingStorage() {
  const owners = storage();
  const recovery = createCallRecovery(owners);
  recovery.reserve("call-seed");
  recovery.finishAdmittedCall(allocation("call-seed"), { ...outcome("call-seed"), durationMs: 0 });
  appointment(owners.ledger);
  return owners;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Scheduling call recovery", () => {
  it("releases the slot and claim before settling a failed session with confirmed hangup", () => {
    const owners = storage();
    const claim = join(owners.dataDir, "active-call.json");
    const evidence = createCallEvidence({ perMinuteMicroUsd: 50_000, now: () => NOW });
    const recovery = createCallRecovery({ ...owners, evidence });
    const atRelease: { claimed: boolean; reserved: number }[] = [];
    const call = allocation("call-failed", () => {
      atRelease.push({
        claimed: existsSync(claim),
        reserved: recovery.snapshot().budget.reservedMicroUsd,
      });
    });
    recovery.reserve(call.callId);
    recovery.finishAdmittedCall(call, {
      ...outcome(call.callId),
      status: "failed",
      error: "WebSocket error",
    });

    expect(atRelease).toEqual([{ claimed: true, reserved: 1_040_000 }]);
    expect(existsSync(claim)).toBe(false);
    expect(recovery.snapshot().budget).toMatchObject({ spentMicroUsd: 83_200, reservedMicroUsd: 0 });
    expect(evidence.list()).toMatchObject([{
      callId: call.callId,
      status: "failed",
      error: "websocket_failed",
      estimatedCostMicroUsd: 50_000,
      recordedAt: NOW.toISOString(),
    }]);
  });

  it("stores the full spend and pause before release when hangup success is absent", () => {
    const owners = storage();
    const claim = join(owners.dataDir, "active-call.json");
    const atRelease: { claim: string; ledger: string }[] = [];
    const call = allocation("call-cutoff", () => {
      atRelease.push({
        claim: readFileSync(claim, "utf8"),
        ledger: readFileSync(join(owners.dataDir, BUDGET_LEDGER_FILE), "utf8"),
      });
    });
    const recovery = createCallRecovery(owners);
    recovery.reserve(call.callId);
    recovery.finishAdmittedCall(call, {
      ...outcome(call.callId),
      hangupSucceeded: undefined,
      durationMs: 600_000,
      durationWarningSent: true,
      error: "duration_limit_reached",
    });

    expect(atRelease).toHaveLength(1);
    expect(JSON.parse(atRelease[0]!.claim).callId).toBe(call.callId);
    const stored = JSON.parse(atRelease[0]!.ledger);
    expect(stored).toMatchObject({ spentMicroUsd: 1_040_000, callEndUnconfirmed: true });
    expect(stored.reservations).toEqual({});
    expect(existsSync(claim)).toBe(false);
    expect(owners.evidence.list()).toMatchObject([{
      callId: call.callId,
      status: "failed",
      error: "call_end_unconfirmed",
      durationMs: 600_000,
      durationWarningSent: true,
      estimatedCostMicroUsd: 1_040_000,
    }]);
    const restarted = createCallRecovery(owners);
    expect(restarted.snapshot().budget).toMatchObject({
      spentMicroUsd: 1_040_000,
      reservedMicroUsd: 0,
      pauseReason: "call_end_unconfirmed",
    });
    expect(restarted.clearCallEndUnconfirmed()).toBe(true);
    expect(restarted.reserve("call-next").admitted).toBe(true);
  });

  it.each([true, false])(
    "charges a reservation once on restart after a budget clock exception (hangupSucceeded=%s)",
    (confirmed) => {
      const owners = storage();
      let failNextRead = false;
      let releases = 0;
      const claim = join(owners.dataDir, "active-call.json");
      let atFailure: { releases: number; claimed: boolean } | undefined;
      const now = () => {
        if (failNextRead) {
          failNextRead = false;
          atFailure = { releases, claimed: existsSync(claim) };
          throw new Error("budget clock unavailable");
        }
        return NOW;
      };
      const recovery = createCallRecovery({ ...owners, budget: { now } });
      const call = allocation("call-clock", () => { releases += 1; });
      recovery.reserve(call.callId);
      failNextRead = true;
      recovery.finishAdmittedCall(call, outcome(call.callId, confirmed));

      expect(atFailure).toEqual({ releases: confirmed ? 1 : 0, claimed: !confirmed });
      expect(releases).toBe(confirmed ? 1 : 0);
      expect(existsSync(claim)).toBe(!confirmed);
      expect(owners.evidence.list()).toEqual([]);
      expect(recovery.snapshot().budget).toMatchObject({
        spentMicroUsd: 0, reservedMicroUsd: 1_040_000, admissionsPaused: false,
      });
      const restarted = createCallRecovery(owners);
      expect(restarted.snapshot().recoveredStaleAdmissions).toEqual(confirmed ? [] : [call.callId]);
      expect(restarted.snapshot().budget).toMatchObject({
        spentMicroUsd: 1_040_000, reservedMicroUsd: 0,
      });
      expect(createCallRecovery(owners).snapshot().budget.spentMicroUsd).toBe(1_040_000);
    },
  );

  it("holds the allocation and reservation when the spend and pause write fails", () => {
    const owners = storage();
    const recovery = createCallRecovery(owners);
    let released = false;
    const call = allocation("call-held", () => { released = true; });
    recovery.reserve(call.callId);
    const ledger = join(owners.dataDir, BUDGET_LEDGER_FILE);
    const before = readFileSync(ledger);
    chmodSync(ledger, 0o400);
    recovery.finishAdmittedCall(call, outcome(call.callId, false));
    chmodSync(ledger, 0o600);

    expect(released).toBe(false);
    expect(owners.evidence.list()).toEqual([]);
    expect(readFileSync(ledger)).toEqual(before);
    expect(recovery.snapshot().budget).toMatchObject({
      spentMicroUsd: 0, reservedMicroUsd: 1_040_000, admissionsPaused: false,
    });
    expect(createCallRecovery(owners).snapshot()).toMatchObject({
      recoveredStaleAdmissions: [call.callId],
      budget: { spentMicroUsd: 1_040_000, reservedMicroUsd: 0 },
    });
  });

  it.each([true, false])(
    "keeps completed accounting without retry when evidence projection fails (hangupSucceeded=%s)",
    (confirmed) => {
      const owners = storage();
      const claim = join(owners.dataDir, "active-call.json");
      let releases = 0;
      let atFailure: { releases: number; claimed: boolean; budget: BudgetSnapshot } | undefined;
      const evidence = createCallEvidence({
        dataDir: owners.dataDir,
        now: () => {
          // A retry would succeed and publish a row.
          if (atFailure) return NOW;
          atFailure = { releases, claimed: existsSync(claim), budget: recovery.snapshot().budget };
          throw new Error("evidence clock unavailable");
        },
      });
      const recovery = createCallRecovery({ ...owners, evidence });
      const call = allocation("call-projection", () => { releases += 1; });
      recovery.reserve(call.callId);
      recovery.finishAdmittedCall(call, outcome(call.callId, confirmed));

      const expected = {
        spentMicroUsd: confirmed ? 83_200 : 1_040_000,
        reservedMicroUsd: 0,
        admissionsPaused: !confirmed,
      };
      expect(atFailure).toMatchObject({ releases: 1, claimed: false, budget: expected });
      expect(evidence.list()).toEqual([]);
      expect(createCallEvidence({ dataDir: owners.dataDir }).list()).toEqual([]);
      expect(releases).toBe(1);
      expect(existsSync(claim)).toBe(false);
      expect(recovery.snapshot().budget).toMatchObject(expected);
      expect(createCallRecovery(owners).snapshot().budget).toMatchObject(expected);
    },
  );

  it("admits calls in an entirely fresh durable directory", async () => {
    const recovery = createCallRecovery(storage());

    expect(await recovery.beforeAdmission()).toEqual({
      admissionAvailable: true,
      missing: [],
      reconciliation: [],
    });
    expect(recovery.reserve("call-fresh").admitted).toBe(true);
    expect(recovery.snapshot().budget.reservedMicroUsd).toBe(1_040_000);
    recovery.finishAdmittedCall(allocation("call-fresh"), outcome("call-fresh"));
    expect(recovery.snapshot().budget.spentMicroUsd).toBe(83_200);
  });

  it.each(["Appointment ledger", "Scheduling call evidence"])(
    "keeps a missing budget absent when %s exists, without cleanup or reconciliation",
    async (source) => {
      const owners = storage();
      if (source === "Appointment ledger") appointment(owners.ledger);
      else oldEvidence(owners.evidence);
      const recordFile = join(owners.dataDir, source === "Appointment ledger" ? "bookings.jsonl" : OPERATIONAL_RECORDS_FILE);
      const original = readFileSync(recordFile, "utf8");
      let reconciliations = 0;
      const recovery = createCallRecovery({
        ...owners,
        reconcile: async () => { reconciliations += 1; return []; },
      });

      expect(await recovery.beforeAdmission()).toEqual({
        admissionAvailable: false,
        reason: "restored_state_incomplete",
        missing: [BUDGET_LEDGER_FILE],
        reconciliation: [],
      });
      expect(recovery.snapshot().budget.spentMicroUsd).toBe(0);
      expect(existsSync(join(owners.dataDir, BUDGET_LEDGER_FILE))).toBe(false);
      expect(readFileSync(recordFile, "utf8")).toBe(original);
      expect(reconciliations).toBe(0);
    },
  );

  it.each([
    "not-json{\n",
    "{}\n",
    '{"periodId":"2026-11","spentMicroUsd":"12000000","reservations":{}}\n',
    '{"periodId":"2026-11","spentMicroUsd":0,"reservations":{},"callEndUnconfirmed":"yes"}\n',
  ])(
    "preserves an unusable budget and retained records: %s",
    async (original) => {
      const owners = storage();
      appointment(owners.ledger);
      appointment(owners.ledger, "failed");
      oldEvidence(owners.evidence);
      const budgetPath = join(owners.dataDir, BUDGET_LEDGER_FILE);
      writeFileSync(budgetPath, original);
      const bookings = readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8");
      const evidence = readFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "utf8");
      let reconciliations = 0;
      const recovery = createCallRecovery({
        ...owners,
        reconcile: async () => { reconciliations += 1; return []; },
      });

      expect((await recovery.beforeAdmission()).reason).toBe("restored_state_incomplete");
      expect(readFileSync(budgetPath, "utf8")).toBe(original);
      expect(readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8")).toBe(bookings);
      expect(readFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "utf8")).toBe(evidence);
      expect(recovery.snapshot().budget.spentMicroUsd).toBe(0);
      expect(reconciliations).toBe(0);
    },
  );

  it("blocks an unreadable budget path without replacing it", async () => {
    const owners = storage();
    const budgetPath = join(owners.dataDir, BUDGET_LEDGER_FILE);
    mkdirSync(budgetPath);
    const recovery = createCallRecovery(owners);
    expect((await recovery.beforeAdmission()).missing).toEqual([BUDGET_LEDGER_FILE]);
    expect(readdirSync(budgetPath)).toEqual([]);
  });

  it("keeps missing callback salt sticky while preserving budget spend and stale call identity", async () => {
    const owners = storage();
    const first = createCallRecovery(owners);
    first.reserve("call-interrupted");
    const row = appointment(owners.ledger);
    owners.ledger.record({ ...row, numberHash: owners.ledger.hashCallbackNumber("+15551239876") });
    oldEvidence(owners.evidence);
    const bookings = readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8");
    const evidence = readFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "utf8");
    const saltPath = join(owners.dataDir, "callback-salt");
    const salt = readFileSync(saltPath);
    rmSync(saltPath);
    let reconciliations = 0;
    const recovery = createCallRecovery({
      ...owners,
      ledger: createAppointmentLedger({ dataDir: owners.dataDir }),
      reconcile: async () => { reconciliations += 1; return []; },
    });

    expect((await recovery.beforeAdmission()).missing).toEqual(["callback-salt"]);
    expect(recovery.snapshot()).toMatchObject({
      recoveredStaleAdmissions: ["call-interrupted"],
      budget: { spentMicroUsd: 1_040_000, reservedMicroUsd: 0 },
    });
    expect(existsSync(join(owners.dataDir, "active-call.json"))).toBe(false);
    expect(readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8")).toBe(bookings);
    expect(readFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "utf8")).toBe(evidence);
    writeFileSync(saltPath, salt);
    expect((await recovery.beforeAdmission()).reason).toBe("restored_state_incomplete");
    expect(reconciliations).toBe(0);
  });

  it("retains interrupted usage across restarts and pairs live claims with reservations", () => {
    const owners = storage();
    const first = createCallRecovery(owners);
    expect(first.reserve("call-interrupted").admitted).toBe(true);
    const claimPath = join(owners.dataDir, "active-call.json");
    expect(JSON.parse(readFileSync(claimPath, "utf8"))).toEqual({
      callId: "call-interrupted",
      admittedAt: expect.any(String),
    });

    const restarted = createCallRecovery(owners);
    expect(restarted.snapshot()).toMatchObject({
      recoveredStaleAdmissions: ["call-interrupted"],
      budget: { spentMicroUsd: 1_040_000, reservedMicroUsd: 0 },
    });
    expect(existsSync(claimPath)).toBe(false);
    const again = createCallRecovery(owners);
    expect(again.snapshot().budget.spentMicroUsd).toBe(1_040_000);
    expect(again.snapshot().recoveredStaleAdmissions).toEqual([]);
    again.reserve("call-live");
    again.finishAdmittedCall(allocation("call-live"), outcome("call-live"));
    expect(existsSync(claimPath)).toBe(false);
    expect(again.snapshot().budget).toMatchObject({ spentMicroUsd: 1_123_200, reservedMicroUsd: 0 });
  });

  it("writes no claim for a refused reservation", () => {
    const owners = storage();
    const recovery = createCallRecovery({
      ...owners,
      budget: { ...owners.budget, monthlyTargetMicroUsd: 1, fixedMonthlyMicroUsd: 0 },
    });
    expect(recovery.reserve("call-refused")).toMatchObject({ admitted: false, reason: "budget_exhausted" });
    expect(existsSync(join(owners.dataDir, "active-call.json"))).toBe(false);
  });

  it.each([true, false])("preserves another call's claim and reservation (hangupSucceeded=%s)", (confirmed) => {
    const owners = storage();
    const recovery = createCallRecovery(owners);
    recovery.reserve("call-first");
    recovery.reserve("call-second");
    const claimPath = join(owners.dataDir, "active-call.json");
    const secondClaim = readFileSync(claimPath, "utf8");
    recovery.finishAdmittedCall(allocation("call-first"), outcome("call-first", confirmed));
    expect(readFileSync(claimPath, "utf8")).toBe(secondClaim);
    expect(recovery.snapshot().budget).toMatchObject({
      spentMicroUsd: confirmed ? 83_200 : 1_040_000, reservedMicroUsd: 1_040_000,
    });
    recovery.finishAdmittedCall(allocation("call-second"), outcome("call-second"));
    expect(existsSync(claimPath)).toBe(false);
    expect(recovery.snapshot().budget).toMatchObject({
      spentMicroUsd: confirmed ? 166_400 : 1_123_200, reservedMicroUsd: 0,
    });
  });

  it("keeps claim I/O best effort", () => {
    const owners = storage();
    mkdirSync(join(owners.dataDir, "active-call.json"));
    const recovery = createCallRecovery(owners);
    expect(recovery.reserve("call-live").admitted).toBe(true);
    recovery.finishAdmittedCall(allocation("call-live"), outcome("call-live"));
    expect(recovery.snapshot().budget.spentMicroUsd).toBe(83_200);
    expect(recovery.snapshot().budget.reservedMicroUsd).toBe(0);
  });

  it("compacts shared owners before reconciliation, preserving unresolved Appointment identities", async () => {
    const owners = pendingStorage();
    const pending = owners.ledger.unresolvedOperations()[0];
    appointment(owners.ledger, "failed");
    oldEvidence(owners.evidence);
    let observed;
    const recovery = createCallRecovery({
      ...owners,
      reconcile: async () => {
        observed = {
          pending: owners.ledger.unresolvedOperations(),
          failed: owners.ledger.latestForOperation("op-failed"),
          evidence: owners.evidence.list(),
        };
        return [{ status: "resolved" }];
      },
    });
    expect(await recovery.beforeAdmission()).toMatchObject({ admissionAvailable: true });
    expect(observed).toEqual({ pending: [pending], failed: undefined, evidence: [] });
    expect(readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8")).toBe(`${JSON.stringify(pending)}\n`);
    expect(readFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "utf8")).toBe("");
  });

  it("throws on evidence cleanup failure after recovering usage and claim, before compacting the Appointment ledger", () => {
    const owners = pendingStorage();
    createCallRecovery(owners).reserve("call-interrupted");
    appointment(owners.ledger, "failed");
    const bookings = readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8");
    writeFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "not-json\n");
    let reconciliations = 0;
    expect(() => createCallRecovery({
      ...owners,
      reconcile: async () => { reconciliations += 1; return []; },
    })).toThrow("Failed to load");
    expect(readFileSync(join(owners.dataDir, "bookings.jsonl"), "utf8")).toBe(bookings);
    expect(existsSync(join(owners.dataDir, "active-call.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(owners.dataDir, BUDGET_LEDGER_FILE), "utf8"))).toMatchObject({
      spentMicroUsd: 1_040_000,
      reservations: {},
    });
    expect(reconciliations).toBe(0);
  });

  it("throws on Appointment cleanup failure after compacting evidence and before reconciliation", () => {
    const owners = pendingStorage();
    oldEvidence(owners.evidence);
    const bookingsPath = join(owners.dataDir, "bookings.jsonl");
    rmSync(bookingsPath);
    mkdirSync(bookingsPath);
    let reconciliations = 0;
    expect(() => createCallRecovery({
      ...owners,
      reconcile: async () => { reconciliations += 1; return []; },
    })).toThrow();
    expect(owners.evidence.list()).toEqual([]);
    expect(readFileSync(join(owners.dataDir, OPERATIONAL_RECORDS_FILE), "utf8")).toBe("");
    expect(reconciliations).toBe(0);
  });

  it("awaits deferred initial reconciliation and retries pending recovery on the first admission", async () => {
    const owners = pendingStorage();
    let finish!: (rows: { status: string }[]) => void;
    const initial = new Promise<{ status: string }[]>((resolve) => { finish = resolve; });
    let attempts = 0;
    const recovery = createCallRecovery({
      ...owners,
      reconcile: () => ++attempts === 1 ? initial : Promise.resolve([{ status: "resolved" }]),
    });
    expect(recovery.snapshot().recovery.reason).toBe("recovery_pending");
    let completed = false;
    const readiness = recovery.beforeAdmission().then((result) => { completed = true; return result; });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(attempts).toBe(1);
    finish([{ status: "unresolved" }]);
    expect(await readiness).toMatchObject({ admissionAvailable: true, reconciliation: [{ status: "resolved" }] });
    expect(attempts).toBe(2);
  });

  it("makes exactly one pending retry per admission and permits later recovery", async () => {
    const owners = pendingStorage();
    let attempts = 0;
    const recovery = createCallRecovery({
      ...owners,
      reconcile: async () => [{ status: ++attempts < 4 ? "unresolved" : "resolved" }],
    });
    expect((await recovery.beforeAdmission()).reason).toBe("recovery_pending");
    expect(attempts).toBe(2);
    expect((await recovery.beforeAdmission()).reason).toBe("recovery_pending");
    expect(attempts).toBe(3);
    expect((await recovery.beforeAdmission()).admissionAvailable).toBe(true);
    expect(attempts).toBe(4);
    await recovery.beforeAdmission();
    expect(attempts).toBe(4);
  });

  it("makes newly discovered incomplete state sticky without reconciling again", async () => {
    const owners = pendingStorage();
    let attempts = 0;
    const recovery = createCallRecovery({
      ...owners,
      reconcile: async () => { attempts += 1; return [{ status: "unresolved" }]; },
    });
    const budgetPath = join(owners.dataDir, BUDGET_LEDGER_FILE);
    const original = readFileSync(budgetPath);
    rmSync(budgetPath);
    expect((await recovery.beforeAdmission()).reason).toBe("restored_state_incomplete");
    writeFileSync(budgetPath, original);
    expect((await recovery.beforeAdmission()).reason).toBe("restored_state_incomplete");
    expect(attempts).toBe(1);
  });

  it("preserves availability when no reconciliation callback is supplied", async () => {
    const recovery = createCallRecovery(pendingStorage());
    expect(recovery.snapshot().recovery.reason).toBe("recovery_pending");
    expect(await recovery.beforeAdmission()).toEqual({ admissionAvailable: true, missing: [], reconciliation: [] });
  });

  it("skips durable work without a durable directory even when the shared owners hold records", async () => {
    const owners = pendingStorage();
    oldEvidence(owners.evidence);
    const claimPath = join(owners.dataDir, "active-call.json");
    writeFileSync(claimPath, '{"callId":"other-process"}');
    rmSync(join(owners.dataDir, BUDGET_LEDGER_FILE));
    let reconciliations = 0;
    const recovery = createCallRecovery({
      ledger: owners.ledger,
      evidence: owners.evidence,
      reconcile: async () => { reconciliations += 1; return [{ status: "unresolved" }]; },
    });
    expect((await recovery.beforeAdmission()).admissionAvailable).toBe(true);
    recovery.reserve("call-memory");
    recovery.finishAdmittedCall(allocation("call-memory"), outcome("call-memory"));
    expect(createCallEvidence({ dataDir: owners.dataDir }).list().map((row) => row.callId))
      .toEqual(["call-seed", "call-old", "call-memory"]);
    expect(owners.ledger.unresolvedOperations()).toHaveLength(1);
    expect(readFileSync(claimPath, "utf8")).toBe('{"callId":"other-process"}');
    expect(existsSync(join(owners.dataDir, BUDGET_LEDGER_FILE))).toBe(false);
    expect(reconciliations).toBe(0);
  });

  it("returns detached snapshots without reading storage, cleaning records, or reconciling", async () => {
    const owners = pendingStorage();
    let attempts = 0;
    const recovery = createCallRecovery({
      ...owners,
      reconcile: async () => { attempts += 1; return [{ status: "unresolved" }]; },
    });
    await recovery.beforeAdmission();
    oldEvidence(owners.evidence);
    const evidencePath = join(owners.dataDir, OPERATIONAL_RECORDS_FILE);
    const evidence = readFileSync(evidencePath, "utf8");
    rmSync(join(owners.dataDir, BUDGET_LEDGER_FILE));
    const original = recovery.snapshot();
    const detached = recovery.snapshot();
    expect(detached).toEqual(original);
    expect(detached.recovery).not.toBe(original.recovery);
    expect(detached.recovery.missing).not.toBe(original.recovery.missing);
    expect(detached.recovery.reconciliation[0]).not.toBe(original.recovery.reconciliation[0]);
    expect(detached.recoveredStaleAdmissions).not.toBe(original.recoveredStaleAdmissions);
    expect(detached.budget).not.toBe(original.budget);
    expect(detached.recovery.reason).toBe("recovery_pending");
    expect(readFileSync(evidencePath, "utf8")).toBe(evidence);
    expect(attempts).toBe(2);
    expect((await recovery.beforeAdmission()).reason).toBe("restored_state_incomplete");
  });

  it("handles eager reconciliation rejection and rethrows it from every readiness call", async () => {
    const failure = new Error("unexpected Calendar adapter failure");
    let attempts = 0;
    const recovery = createCallRecovery({
      ...pendingStorage(),
      reconcile: async () => { attempts += 1; throw failure; },
    });
    // Give an unhandled rejection a full turn to surface before observing readiness.
    await new Promise((resolve) => setImmediate(resolve));
    await expect(recovery.beforeAdmission()).rejects.toBe(failure);
    await expect(recovery.beforeAdmission()).rejects.toBe(failure);
    expect(recovery.snapshot().recovery.reason).toBe("recovery_pending");
    expect(attempts).toBe(1);
  });

  it("rejects unexpected admission-time assessment failures and permits a later retry", async () => {
    const failure = new Error("unexpected retry failure");
    let attempts = 0;
    const recovery = createCallRecovery({
      ...pendingStorage(),
      reconcile: async () => {
        attempts += 1;
        if (attempts === 2) throw failure;
        return [{ status: attempts === 1 ? "unresolved" : "resolved" }];
      },
    });
    await expect(recovery.beforeAdmission()).rejects.toBe(failure);
    expect((await recovery.beforeAdmission()).admissionAvailable).toBe(true);
    expect(attempts).toBe(3);
  });
});
