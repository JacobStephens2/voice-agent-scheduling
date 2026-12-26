import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUDGET_LEDGER_FILE, billingPeriodId, estimateCallCostMicroUsd } from "../src/budget.js";
import { createAppointmentLedger } from "../src/calendar/appointment-ledger.js";
import { createCallLifecycleManager, type CallLifecycleManager } from "../src/lifecycle.js";
import { createSchedulingServer } from "../src/server.js";
import type { BookingTool } from "../src/session.js";
import { createSyntheticAvailabilityTool } from "../src/synthetic-calendar.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import {
  WEBHOOK_SECRET,
  incomingCallPayload,
  recordedEvidence,
  seedPendingAppointmentRecovery,
  signedHeaders,
} from "./helpers.js";

const PER_MINUTE_MICRO_USD = 60_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createManager(options: {
  sockets: FakeRealtimeSocket[];
  dataDir?: string;
  hangupCall?: (callId: string) => Promise<void>;
  booking?: BookingTool;
  maxCallDurationMs?: number;
  warningLeadMs?: number;
  pauseAdmissions?: boolean;
  allowedCallerNumbers?: readonly string[];
  monthlyTargetMicroUsd?: number;
  fixedMonthlyMicroUsd?: number;
}) {
  return createCallLifecycleManager({
    webhookSecret: WEBHOOK_SECRET,
    apiKey: "test-xai-key",
    maxConcurrentCalls: 1,
    availabilityTool: createSyntheticAvailabilityTool(),
    connectWebSocket: (url, headers) => {
      const socket = new FakeRealtimeSocket(url, headers);
      options.sockets.push(socket);
      return socket;
    },
    hangupCall: options.hangupCall,
    booking: options.booking,
    dataDir: options.dataDir,
    perMinuteMicroUsd: PER_MINUTE_MICRO_USD,
    maxCallDurationMs: options.maxCallDurationMs,
    warningLeadMs: options.warningLeadMs,
    pauseAdmissions: options.pauseAdmissions,
    allowedCallerNumbers: options.allowedCallerNumbers,
    monthlyTargetMicroUsd: options.monthlyTargetMicroUsd,
    fixedMonthlyMicroUsd: options.fixedMonthlyMicroUsd,
    referenceTime: new Date("2026-09-07T14:00:00-04:00"),
  });
}

async function admit(
  manager: CallLifecycleManager,
  callId: string,
  webhookId: string,
): Promise<void> {
  const response = await manager.handleWebhook(
    signedHeaders(incomingCallPayload({ callId }), { webhookId }),
  );
  expect(response).toEqual({
    statusCode: 200,
    body: `{"status":"admitted","call_id":"${callId}"}`,
  });
}

describe("admitted Scheduling call release waits for hangup success", () => {
  it("keeps the slot, claim, and reservation until hangup succeeds, then settles the observed duration", async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-hold-"));
    const sockets: FakeRealtimeSocket[] = [];
    const releases = new Map<string, () => void>();
    const hangups: string[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      hangupCall: (callId) => {
        hangups.push(callId);
        return new Promise((resolve) => {
          releases.set(callId, resolve);
        });
      },
    });
    try {
      await admit(manager, "call-hold", "evt-hold");
      await vi.advanceTimersByTimeAsync(4_000);
      const reserved = manager.budgetSnapshot().reservedMicroUsd;
      expect(reserved).toBeGreaterThan(0);

      sockets[0]!.close();
      const refused = await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-while-held" }), { webhookId: "evt-while-held" }),
      );

      expect(refused).toEqual({
        statusCode: 429,
        body: '{"error":"concurrency_limit_reached"}',
      });
      expect(hangups).toEqual(["call-hold", "call-while-held"]);
      expect(manager.activeCallCount()).toBe(1);
      expect(JSON.parse(readFileSync(join(dataDir, "active-call.json"), "utf8"))).toMatchObject({
        callId: "call-hold",
      });
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });
      expect(manager.admissionsStatus().paused).toBe(false);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(manager.activeCallCount()).toBe(1);
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });

      releases.get("call-hold")!();
      await vi.advanceTimersByTimeAsync(0);

      expect(manager.activeCallCount()).toBe(0);
      expect(existsSync(join(dataDir, "active-call.json"))).toBe(false);
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 4_000 });
      expect(manager.listEvidence()).toMatchObject([{ callId: "call-hold", durationMs: 4_000 }]);

      const retry = await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-after-hangup" }), { webhookId: "evt-after-hangup" }),
      );
      expect(retry.statusCode).toBe(200);
    } finally {
      for (const release of releases.values()) {
        release();
      }
      for (const socket of sockets) {
        socket.close();
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("spends the full reservation and pauses admission when hangup fails", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-fail-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    try {
      await admit(manager, "call-hangup-fail", "evt-hangup-fail");
      const reserved = manager.budgetSnapshot().reservedMicroUsd;
      expect(reserved).toBe(750_000);
      sockets[0]!.close();
      const evidence = await recordedEvidence(() => manager.listEvidence(), "call-hangup-fail");

      expect(evidence).toMatchObject({
        status: "failed",
        error: "call_end_unconfirmed",
        estimatedCostMicroUsd: 750_000,
      });
      expect(estimateCallCostMicroUsd(evidence.durationMs, PER_MINUTE_MICRO_USD)).not.toBe(750_000);
      expect(manager.activeCallCount()).toBe(0);
      expect(existsSync(join(dataDir, "active-call.json"))).toBe(false);
      expect(existsSync(join(dataDir, "admission-pause.json"))).toBe(false);
      expect(JSON.parse(readFileSync(join(dataDir, "budget-ledger.json"), "utf8"))).toMatchObject({
        spentMicroUsd: 750_000,
        reservations: {},
        callEndUnconfirmed: true,
      });
      expect(manager.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: 750_000,
        admissionsPaused: true,
        pauseReason: "call_end_unconfirmed",
      });
      expect(manager.admissionsStatus()).toEqual({
        paused: true,
        reason: "call_end_unconfirmed",
      });
      expect(await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-after-failed-hangup" }), {
          webhookId: "evt-after-failed-hangup",
        }),
      )).toEqual({
        statusCode: 503,
        body: '{"error":"call_end_unconfirmed"}',
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("spends the full reservation at the 10 second bound and ignores a later hangup success", async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-bound-"));
    const sockets: FakeRealtimeSocket[] = [];
    let releaseHangup = () => {};
    const manager = createManager({
      sockets,
      dataDir,
      hangupCall: () => new Promise((resolve) => {
        releaseHangup = resolve;
      }),
    });
    try {
      await admit(manager, "call-pending", "evt-pending");
      const reserved = manager.budgetSnapshot().reservedMicroUsd;
      expect(reserved).toBe(750_000);
      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(manager.activeCallCount()).toBe(1);
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });
      expect(manager.admissionsStatus().paused).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(manager.activeCallCount()).toBe(0);
      expect(existsSync(join(dataDir, "active-call.json"))).toBe(false);
      expect(manager.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: 750_000,
        pauseReason: "call_end_unconfirmed",
      });
      expect(manager.admissionsStatus()).toEqual({
        paused: true,
        reason: "call_end_unconfirmed",
      });
      expect(manager.listEvidence()).toMatchObject([{
        callId: "call-pending",
        status: "failed",
        error: "call_end_unconfirmed",
        estimatedCostMicroUsd: 750_000,
      }]);

      releaseHangup();
      await vi.advanceTimersByTimeAsync(0);

      expect(manager.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: 750_000,
        pauseReason: "call_end_unconfirmed",
      });
      expect(manager.admissionsStatus()).toEqual({
        paused: true,
        reason: "call_end_unconfirmed",
      });
      expect(manager.listEvidence()).toMatchObject([{
        estimatedCostMicroUsd: 750_000,
        error: "call_end_unconfirmed",
      }]);
    } finally {
      releaseHangup();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not wait or hold a slot when a refused call's hangup stays pending", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    let hangupStarted = false;
    const manager = createManager({
      sockets,
      allowedCallerNumbers: ["+15550001111"],
      hangupCall: () => {
        hangupStarted = true;
        return new Promise(() => {});
      },
    });
    const outcome = await Promise.race([
      manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-refused" }), { webhookId: "evt-refused" }),
      ).then((response) => ({ kind: "response" as const, response })),
      new Promise((resolve) => setTimeout(() => resolve({ kind: "timeout" as const }), 200)),
    ]);

    expect(outcome).toEqual({
      kind: "response",
      response: { statusCode: 403, body: '{"error":"unauthorized_caller"}' },
    });
    expect(hangupStarted).toBe(true);
    expect(sockets).toHaveLength(0);
    expect(manager.activeCallCount()).toBe(0);
    expect(manager.admissionsStatus().paused).toBe(false);
  });

  it("does not wait or keep the provisional slot when a handoff never starts and hangup stays pending", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    let hangupStarted = false;
    const manager = createManager({
      sockets,
      pauseAdmissions: true,
      hangupCall: () => {
        hangupStarted = true;
        return new Promise(() => {});
      },
    });
    const outcome = await Promise.race([
      manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-not-handed-off" }), { webhookId: "evt-not-handed-off" }),
      ).then((response) => ({ kind: "response" as const, response })),
      new Promise((resolve) => setTimeout(() => resolve({ kind: "timeout" as const }), 200)),
    ]);

    expect(outcome).toEqual({
      kind: "response",
      response: { statusCode: 503, body: '{"error":"operator_paused"}' },
    });
    expect(hangupStarted).toBe(true);
    expect(sockets).toHaveLength(0);
    expect(manager.activeCallCount()).toBe(0);
    expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 0 });
  });

  it("lets an accepted confirmation finish while hangup is still pending", async () => {
    vi.useFakeTimers();
    const sockets: FakeRealtimeSocket[] = [];
    let confirmSettled = false;
    let resolveConfirm: (value: { status: string; message: string }) => void = () => {};
    const confirmGate = new Promise<{ status: string; message: string }>((resolve) => {
      resolveConfirm = resolve;
    }).then((result) => {
      confirmSettled = true;
      return result;
    });
    const calls: string[] = [];
    const manager = createManager({
      sockets,
      maxCallDurationMs: 120,
      warningLeadMs: 60,
      hangupCall: () => new Promise(() => {}),
      booking: {
        definitions: () => [
          {
            type: "function",
            name: "confirm_appointment",
            description: "Create the proposed appointment.",
            parameters: { type: "object", properties: {}, required: [] },
          },
        ],
        openCall: () => ({
          observe() {},
          close() {},
          execute: (name) => {
            calls.push(name);
            return confirmGate;
          },
        }),
      },
    });

    await admit(manager, "call-confirm", "evt-confirm");
    sockets[0]!.receive({
      type: "response.function_call_arguments.done",
      call_id: "tool-early-confirm",
      name: "confirm_appointment",
      arguments: JSON.stringify({ confirmed: true, proposalId: "proposal-1" }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["confirm_appointment"]);

    await vi.advanceTimersByTimeAsync(120);
    const sentAtCutoff = sockets[0]!.sent.length;
    resolveConfirm({ status: "booked", message: "The appointment is booked." });
    await vi.advanceTimersByTimeAsync(0);

    expect(confirmSettled).toBe(true);
    expect(sockets[0]!.sent).toHaveLength(sentAtCutoff);
    expect(manager.activeCallCount()).toBe(1);
    expect(manager.budgetSnapshot().spentMicroUsd).toBe(0);
  });

  it("treats a production hangup response as success only when the provider accepts it within 10 seconds", async () => {
    const rejectedDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-rejected-"));
    const acceptedDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-accepted-"));
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
      const rejectedSockets: FakeRealtimeSocket[] = [];
      const rejected = createManager({ sockets: rejectedSockets, dataDir: rejectedDir });
      await admit(rejected, "call-prod-rejected", "evt-prod-rejected");
      const reserved = rejected.budgetSnapshot().reservedMicroUsd;
      rejectedSockets[0]!.close();
      await recordedEvidence(() => rejected.listEvidence(), "call-prod-rejected");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.x.ai/v1/realtime/calls/call-prod-rejected/hangup",
        expect.objectContaining({
          method: "POST",
          headers: { Authorization: "Bearer test-xai-key" },
        }),
      );
      expect(rejected.activeCallCount()).toBe(0);
      expect(existsSync(join(rejectedDir, "active-call.json"))).toBe(false);
      expect(rejected.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: reserved,
        pauseReason: "call_end_unconfirmed",
      });
      expect(rejected.listEvidence()).toMatchObject([{
        callId: "call-prod-rejected",
        status: "failed",
        error: "call_end_unconfirmed",
        estimatedCostMicroUsd: reserved,
      }]);

      vi.useFakeTimers();
      let resolveFetch: (response: Response) => void = () => {};
      fetchMock.mockImplementation(() => new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }));
      const pendingSockets: FakeRealtimeSocket[] = [];
      const pending = createManager({ sockets: pendingSockets });
      await admit(pending, "call-prod-pending", "evt-prod-pending");
      const pendingReserved = pending.budgetSnapshot().reservedMicroUsd;
      pendingSockets[0]!.close();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(pending.activeCallCount()).toBe(1);
      expect(pending.budgetSnapshot().spentMicroUsd).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(pending.activeCallCount()).toBe(0);
      expect(pending.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: pendingReserved,
        pauseReason: "call_end_unconfirmed",
      });
      resolveFetch(new Response(null, { status: 200 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(pending.activeCallCount()).toBe(0);
      expect(pending.budgetSnapshot().spentMicroUsd).toBe(pendingReserved);
      expect(pending.admissionsStatus()).toEqual({
        paused: true,
        reason: "call_end_unconfirmed",
      });

      fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
      const acceptedSockets: FakeRealtimeSocket[] = [];
      const accepted = createManager({ sockets: acceptedSockets, dataDir: acceptedDir });
      await admit(accepted, "call-prod-accepted", "evt-prod-accepted");
      await vi.advanceTimersByTimeAsync(4_000);
      acceptedSockets[0]!.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(accepted.activeCallCount()).toBe(0);
      expect(existsSync(join(acceptedDir, "active-call.json"))).toBe(false);
      expect(accepted.budgetSnapshot()).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 4_000 });
      expect(accepted.listEvidence()).toMatchObject([{ callId: "call-prod-accepted", durationMs: 4_000 }]);
    } finally {
      rmSync(rejectedDir, { recursive: true, force: true });
      rmSync(acceptedDir, { recursive: true, force: true });
    }
  });

  it("keeps the spent reservation and call_end_unconfirmed pause across restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-restart-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    try {
      await admit(manager, "call-restart", "evt-restart");
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-restart");

      const restarted = createManager({ sockets: [], dataDir });
      expect(restarted.activeCallCount()).toBe(0);
      expect(restarted.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: 750_000,
        pauseReason: "call_end_unconfirmed",
      });
      expect(restarted.admissionsStatus()).toEqual({
        paused: true,
        reason: "call_end_unconfirmed",
      });
      expect(await restarted.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-after-restart" }), {
          webhookId: "evt-after-restart",
        }),
      )).toEqual({
        statusCode: 503,
        body: '{"error":"call_end_unconfirmed"}',
      });
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("clears call_end_unconfirmed on resume and still clears an operator pause", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-resume-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    try {
      await admit(manager, "call-resume", "evt-resume");
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-resume");
      manager.pauseAdmissions();
      expect(manager.admissionsStatus()).toEqual({ paused: true, reason: "operator_paused" });
      expect(JSON.parse(readFileSync(join(dataDir, BUDGET_LEDGER_FILE), "utf8")).callEndUnconfirmed).toBe(true);

      expect(manager.resumeAdmissions()).toEqual({ paused: false });
      expect(JSON.parse(readFileSync(join(dataDir, "admission-pause.json"), "utf8")).paused).toBe(false);
      expect(JSON.parse(readFileSync(join(dataDir, BUDGET_LEDGER_FILE), "utf8")).callEndUnconfirmed).toBeUndefined();
      expect(manager.budgetSnapshot().spentMicroUsd).toBe(750_000);

      const retry = await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-after-resume" }), {
          webhookId: "evt-after-resume",
        }),
      );
      expect(retry.statusCode).toBe(200);
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not clear budget_exhausted when resume clears call_end_unconfirmed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-exhausted-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      monthlyTargetMicroUsd: 1_500_000,
      fixedMonthlyMicroUsd: 0,
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    try {
      await admit(manager, "call-exhausted", "evt-exhausted");
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-exhausted");
      expect(manager.admissionsStatus()).toEqual({
        paused: true,
        reason: "call_end_unconfirmed",
      });

      expect(manager.resumeAdmissions()).toEqual({
        paused: true,
        reason: "budget_exhausted",
      });
      expect(await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-still-exhausted" }), {
          webhookId: "evt-still-exhausted",
        }),
      )).toEqual({
        statusCode: 503,
        body: '{"error":"budget_exhausted"}',
      });
      expect(manager.budgetSnapshot().spentMicroUsd).toBe(750_000);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not clear a recovery pause when resume clears call_end_unconfirmed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-recovery-"));
    try {
      const booking = seedPendingAppointmentRecovery(dataDir, () => "unresolved");
      writeFileSync(join(dataDir, BUDGET_LEDGER_FILE), JSON.stringify({
        periodId: billingPeriodId(new Date()),
        fixedMicroUsd: 0,
        spentMicroUsd: 750_000,
        reservations: {},
        callEndUnconfirmed: true,
      }));
      const manager = createManager({ sockets: [], dataDir, booking });
      expect(manager.admissionsStatus()).toEqual({ paused: true, reason: "recovery_pending" });
      expect(await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-during-recovery" }), {
          webhookId: "evt-during-recovery",
        }),
      )).toEqual({
        statusCode: 503,
        body: '{"error":"recovery_pending"}',
      });

      expect(manager.resumeAdmissions()).toEqual({ paused: true, reason: "recovery_pending" });
      expect(JSON.parse(readFileSync(join(dataDir, BUDGET_LEDGER_FILE), "utf8")).callEndUnconfirmed).toBeUndefined();
      expect(manager.budgetSnapshot().spentMicroUsd).toBe(750_000);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("reports restored_state_incomplete ahead of a stored call_end_unconfirmed pause", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-restored-"));
    try {
      createAppointmentLedger({ dataDir }).record({
        operationId: "op-restored",
        eventId: "event-restored",
        callId: "call-restored",
        proposalId: "proposal-restored",
        calendarId: "primary",
        startUtc: "2026-11-20T15:00:00.000Z",
        status: "booked",
        numberHash: "abc123",
      });
      rmSync(join(dataDir, "callback-salt"));
      writeFileSync(join(dataDir, BUDGET_LEDGER_FILE), JSON.stringify({
        periodId: billingPeriodId(new Date()),
        fixedMicroUsd: 0,
        spentMicroUsd: 750_000,
        reservations: {},
        callEndUnconfirmed: true,
      }));
      const manager = createManager({ sockets: [], dataDir });
      expect(manager.admissionsStatus()).toEqual({
        paused: true,
        reason: "restored_state_incomplete",
      });
      expect(await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-during-restore" }), {
          webhookId: "evt-during-restore",
        }),
      )).toEqual({
        statusCode: 503,
        body: '{"error":"restored_state_incomplete"}',
      });

      expect(manager.resumeAdmissions()).toEqual({
        paused: true,
        reason: "restored_state_incomplete",
      });
      expect(JSON.parse(readFileSync(join(dataDir, BUDGET_LEDGER_FILE), "utf8")).callEndUnconfirmed).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("records the spent reservation when hangup fails after the duration limit", async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-limit-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      maxCallDurationMs: 60_000,
      warningLeadMs: 30_000,
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    try {
      await admit(manager, "call-limit", "evt-limit");
      expect(manager.budgetSnapshot().reservedMicroUsd).toBe(75_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.listEvidence()).toMatchObject([{
        callId: "call-limit",
        status: "failed",
        error: "call_end_unconfirmed",
        durationMs: 60_000,
        estimatedCostMicroUsd: 75_000,
      }]);
      expect(manager.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: 0,
        spentMicroUsd: 75_000,
        pauseReason: "call_end_unconfirmed",
      });
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps the slot and claim when the spend and pause cannot be stored", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-unstored-"));
    const ledgerPath = join(dataDir, BUDGET_LEDGER_FILE);
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createManager({
      sockets,
      dataDir,
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    try {
      await admit(manager, "call-unstored", "evt-unstored");
      const reserved = manager.budgetSnapshot().reservedMicroUsd;
      chmodSync(ledgerPath, 0o400);
      sockets[0]!.close();
      await new Promise((resolve) => setImmediate(resolve));

      expect(manager.activeCallCount()).toBe(1);
      expect(existsSync(join(dataDir, "active-call.json"))).toBe(true);
      expect(manager.budgetSnapshot()).toMatchObject({
        reservedMicroUsd: reserved,
        spentMicroUsd: 0,
      });
      expect(manager.admissionsStatus().paused).toBe(false);
      expect(manager.listEvidence()).toEqual([]);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8")).callEndUnconfirmed).toBeUndefined();
    } finally {
      chmodSync(ledgerPath, 0o600);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("reports call_end_unconfirmed from the webhook and from health", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-health-"));
    const sockets: FakeRealtimeSocket[] = [];
    const app = createSchedulingServer({
      port: 0,
      webhookSecret: WEBHOOK_SECRET,
      apiKey: "test-xai-key",
      evidenceToken: "test-evidence-token",
      dataDir,
      perMinuteMicroUsd: PER_MINUTE_MICRO_USD,
      monthlyTargetMicroUsd: 10_000_000,
      fixedMonthlyMicroUsd: 0,
      availabilityTool: createSyntheticAvailabilityTool(),
      connectWebSocket: (url, headers) => {
        const socket = new FakeRealtimeSocket(url, headers);
        sockets.push(socket);
        return socket;
      },
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
    });
    await app.start();
    try {
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("expected a loopback port");
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      expect((await app.lifecycleManager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-health" }), { webhookId: "evt-health" }),
      )).statusCode).toBe(200);
      sockets[0]!.close();
      await recordedEvidence(() => app.lifecycleManager.listEvidence(), "call-health");

      const health = await fetch(`${baseUrl}/health`);
      expect(health.status).toBe(200);
      await expect(health.json()).resolves.toMatchObject({
        admissionsPaused: true,
        pauseReason: "call_end_unconfirmed",
      });

      const payload = incomingCallPayload({ callId: "call-health-next" });
      const signed = signedHeaders(payload, { webhookId: "evt-health-next" });
      const refused = await fetch(`${baseUrl}/xai/sip-webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": signed.id,
          "webhook-timestamp": signed.timestamp,
          "webhook-signature": signed.signature,
        },
        body: payload,
      });
      expect(refused.status).toBe(503);
      await expect(refused.json()).resolves.toEqual({ error: "call_end_unconfirmed" });
    } finally {
      await app.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
