import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCallLifecycleManager, type CallLifecycleManager } from "../src/lifecycle.js";
import { createSyntheticAvailabilityTool } from "../src/synthetic-calendar.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import {
  WEBHOOK_SECRET,
  incomingCallPayload,
  recordedEvidence,
  signedHeaders,
} from "./helpers.js";

const PER_MINUTE_MICRO_USD = 60_000;

afterEach(() => {
  vi.restoreAllMocks();
});

async function admit(manager: CallLifecycleManager, callId: string, webhookId: string): Promise<void> {
  const response = await manager.handleWebhook(
    signedHeaders(incomingCallPayload({ callId }), { webhookId }),
  );
  expect(response.statusCode).toBe(200);
}

describe("unconfirmed hangup across a billing-period boundary", () => {
  it("does not drop another call's outstanding reservation when the period rolls", async () => {
    let now = new Date("2026-01-31T23:50:00.000Z");
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-period-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createCallLifecycleManager({
      webhookSecret: WEBHOOK_SECRET,
      apiKey: "test-xai-key",
      maxConcurrentCalls: 2,
      availabilityTool: createSyntheticAvailabilityTool(),
      connectWebSocket: (url, headers) => {
        const socket = new FakeRealtimeSocket(url, headers);
        sockets.push(socket);
        return socket;
      },
      hangupCall: async () => {
        throw new Error("provider rejected hangup");
      },
      dataDir,
      perMinuteMicroUsd: PER_MINUTE_MICRO_USD,
      monthlyTargetMicroUsd: 25_000_000,
      fixedMonthlyMicroUsd: 0,
      now: () => now,
    });
    try {
      await admit(manager, "call-period-a", "evt-period-a");
      await admit(manager, "call-period-b", "evt-period-b");
      const reserved = manager.budgetSnapshot().reservedMicroUsd;
      expect(reserved).toBe(1_500_000);

      now = new Date("2026-02-01T00:10:00.000Z");
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-period-a");
      sockets[1]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-period-b");

      const snapshot = manager.budgetSnapshot();
      expect(snapshot.spentMicroUsd + snapshot.reservedMicroUsd).toBe(reserved);
      expect(snapshot.reservedMicroUsd).toBe(0);
      expect(snapshot.spentMicroUsd).toBe(reserved);
      expect(snapshot.pauseReason).toBe("call_end_unconfirmed");
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps the other reservation when a confirmed hangup crosses the month first", async () => {
    let now = new Date("2026-01-31T23:50:00.000Z");
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-period-settle-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createCallLifecycleManager({
      webhookSecret: WEBHOOK_SECRET,
      apiKey: "test-xai-key",
      maxConcurrentCalls: 2,
      availabilityTool: createSyntheticAvailabilityTool(),
      connectWebSocket: (url, headers) => {
        const socket = new FakeRealtimeSocket(url, headers);
        sockets.push(socket);
        return socket;
      },
      hangupCall: async () => {},
      dataDir,
      perMinuteMicroUsd: PER_MINUTE_MICRO_USD,
      monthlyTargetMicroUsd: 25_000_000,
      fixedMonthlyMicroUsd: 0,
      now: () => now,
    });
    try {
      await admit(manager, "call-period-a", "evt-period-a");
      await admit(manager, "call-period-b", "evt-period-b");
      expect(manager.budgetSnapshot().reservedMicroUsd).toBe(1_500_000);
      now = new Date("2026-02-01T00:10:00.000Z");
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-period-a");
      expect(manager.budgetSnapshot().reservedMicroUsd).toBe(750_000);
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("successful hangup opening a billing period", () => {
  it("still spends the other call's full reservation when that hangup fails", async () => {
    let now = new Date("2026-01-31T23:50:00.000Z");
    const dataDir = await mkdtemp(join(tmpdir(), "scheduling-hangup-success-period-"));
    const sockets: FakeRealtimeSocket[] = [];
    const manager = createCallLifecycleManager({
      webhookSecret: WEBHOOK_SECRET,
      apiKey: "test-xai-key",
      maxConcurrentCalls: 2,
      availabilityTool: createSyntheticAvailabilityTool(),
      connectWebSocket: (url, headers) => {
        const socket = new FakeRealtimeSocket(url, headers);
        sockets.push(socket);
        return socket;
      },
      hangupCall: async (callId) => {
        if (callId === "call-period-b") {
          throw new Error("provider rejected hangup");
        }
      },
      dataDir,
      perMinuteMicroUsd: PER_MINUTE_MICRO_USD,
      monthlyTargetMicroUsd: 25_000_000,
      fixedMonthlyMicroUsd: 0,
      now: () => now,
    });
    try {
      await admit(manager, "call-period-a", "evt-period-a");
      await admit(manager, "call-period-b", "evt-period-b");
      expect(manager.budgetSnapshot().reservedMicroUsd).toBe(1_500_000);
      now = new Date("2026-02-01T00:10:00.000Z");
      sockets[0]!.close();
      await recordedEvidence(() => manager.listEvidence(), "call-period-a");
      sockets[1]!.close();
      const failed = await recordedEvidence(() => manager.listEvidence(), "call-period-b");
      expect(failed).toMatchObject({
        status: "failed",
        error: "call_end_unconfirmed",
        estimatedCostMicroUsd: 750_000,
      });
      expect(manager.budgetSnapshot().spentMicroUsd).toBeGreaterThanOrEqual(750_000);
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
