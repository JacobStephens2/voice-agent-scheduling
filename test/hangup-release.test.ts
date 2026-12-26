import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCallLifecycleManager, type CallLifecycleManager } from "../src/lifecycle.js";
import type { BookingTool } from "../src/session.js";
import { createSyntheticAvailabilityTool } from "../src/synthetic-calendar.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import { WEBHOOK_SECRET, incomingCallPayload, recordedEvidence, signedHeaders } from "./helpers.js";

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

  it("does not settle or release when hangup fails", async () => {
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
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-hangup-fail");

      expect(manager.activeCallCount()).toBe(1);
      expect(existsSync(join(dataDir, "active-call.json"))).toBe(true);
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });
      expect(manager.admissionsStatus().paused).toBe(false);
      expect(await manager.handleWebhook(
        signedHeaders(incomingCallPayload({ callId: "call-after-failed-hangup" }), {
          webhookId: "evt-after-failed-hangup",
        }),
      )).toEqual({
        statusCode: 429,
        body: '{"error":"concurrency_limit_reached"}',
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not settle or release when hangup is still pending at 10 seconds, including a late success", async () => {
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
      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(manager.activeCallCount()).toBe(1);
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });

      await vi.advanceTimersByTimeAsync(1);
      releaseHangup();
      await vi.advanceTimersByTimeAsync(0);

      expect(manager.activeCallCount()).toBe(1);
      expect(existsSync(join(dataDir, "active-call.json"))).toBe(true);
      expect(manager.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });
      expect(manager.admissionsStatus().paused).toBe(false);
      expect(manager.listEvidence()).toMatchObject([{ callId: "call-pending" }]);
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
      expect(rejected.activeCallCount()).toBe(1);
      expect(JSON.parse(readFileSync(join(rejectedDir, "active-call.json"), "utf8"))).toMatchObject({
        callId: "call-prod-rejected",
      });
      expect(rejected.budgetSnapshot()).toMatchObject({ reservedMicroUsd: reserved, spentMicroUsd: 0 });

      vi.useFakeTimers();
      let resolveFetch: (response: Response) => void = () => {};
      fetchMock.mockImplementation(() => new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }));
      const pendingSockets: FakeRealtimeSocket[] = [];
      const pending = createManager({ sockets: pendingSockets });
      await admit(pending, "call-prod-pending", "evt-prod-pending");
      pendingSockets[0]!.close();
      await vi.advanceTimersByTimeAsync(10_000);
      resolveFetch(new Response(null, { status: 200 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(pending.activeCallCount()).toBe(1);
      expect(pending.budgetSnapshot().spentMicroUsd).toBe(0);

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
});
