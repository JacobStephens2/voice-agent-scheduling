import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPERATIONAL_RECORDS_FILE, createCallEvidence } from "../src/evidence.js";
import { createSchedulingServer, type SchedulingServer } from "../src/server.js";
import { createSyntheticAvailabilityTool } from "../src/synthetic-calendar.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import { WEBHOOK_SECRET, incomingCallPayload, recordedEvidence, signedHeaders } from "./helpers.js";

const TOKEN = "test-evidence-owner-http";
const HEADERS = { authorization: `Bearer ${TOKEN}` };
const NOW = new Date("2026-11-13T15:00:00.000Z");
const applications: SchedulingServer[] = [];
const directories: string[] = [];
const sockets: FakeRealtimeSocket[] = [];

function temporaryDirectory() {
  const dataDir = mkdtempSync(join(tmpdir(), "scheduling-evidence-http-"));
  directories.push(dataDir);
  return dataDir;
}

async function startServer(dataDir?: string, perMinuteMicroUsd?: number) {
  const app = createSchedulingServer({
    port: 0,
    webhookSecret: WEBHOOK_SECRET,
    apiKey: "test-xai-key",
    evidenceToken: TOKEN,
    dataDir,
    perMinuteMicroUsd,
    availabilityTool: createSyntheticAvailabilityTool(),
    connectWebSocket: (url, headers) => {
      const socket = new FakeRealtimeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    hangupCall: async () => undefined,
  });
  applications.push(app);
  await app.start();
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    app,
    cleanup: () => fetch(`${baseUrl}/maintenance/cleanup`, { method: "POST", headers: HEADERS }),
    listing: async () => (await fetch(`${baseUrl}/evidence`, { headers: HEADERS })).json(),
  };
}

async function admit(app: SchedulingServer, callId: string) {
  const response = await app.lifecycleManager.handleWebhook(signedHeaders(incomingCallPayload({ callId }), {
    webhookId: `evt-${callId}`,
  }));
  expect(response.statusCode).toBe(200);
  return sockets.at(-1)!;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const app of applications.splice(0)) await app.stop();
  vi.useRealTimers();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("Scheduling call evidence HTTP cleanup", () => {
  const boundedModel = "grok-voice-".padEnd(64, "x");

  it.each([
    { name: "a truncated ID", reported: `${boundedModel}-truncated`, stored: boundedModel },
    { name: "a digit-prefixed ID", reported: "3d-voice-preview", stored: "3d-voice-preview" },
  ])("exposes $name reported on a mismatched session update", async ({ reported, stored }) => {
    const dataDir = temporaryDirectory();
    const { app, listing } = await startServer(dataDir);
    const callId = "model-mismatch-http";
    const socket = await admit(app, callId);
    socket.receive({ type: "session.created", session: { model: "grok-voice-3.0" } });
    socket.receive({
      type: "session.updated",
      session: { model: reported, reasoning: { effort: "high" } },
    });
    await recordedEvidence(() => app.lifecycleManager.listEvidence(), callId);

    const expected = {
      callId,
      status: "failed",
      error: "model_mismatch",
      modelReported: stored,
    };
    expect(await listing()).toMatchObject([expected]);
    expect(createCallEvidence({ dataDir }).list()).toMatchObject([expected]);
  });

  it.each([
    { name: "free text", model: "Private Caller +12025550123" },
    { name: "a bare phone number", model: "12025550123" },
  ])("omits $name reported as model metadata from durable evidence", async ({ model }) => {
    const dataDir = temporaryDirectory();
    const { app, listing } = await startServer(dataDir);
    const callId = "malformed-model-http";
    const socket = await admit(app, callId);
    socket.receive({
      type: "session.created",
      session: { model },
    });
    await recordedEvidence(() => app.lifecycleManager.listEvidence(), callId);

    const [record] = createCallEvidence({ dataDir }).list();
    expect(record).toMatchObject({ status: "failed", error: "model_mismatch" });
    expect(record).not.toHaveProperty("modelReported");
    expect(await listing()).toEqual([record]);
  });

  it("shares the configured usage rate, masks failures and preserves recorded outcomes across a server restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const dataDir = temporaryDirectory();
    const first = await startServer(dataDir, 120_000);
    const socket = await admit(first.app, "configured-http");
    vi.setSystemTime(new Date("2026-11-13T15:01:00.000Z"));
    socket.receive({ type: "error", error: { message: "provider error with private caller details" } });
    const record = await recordedEvidence(() => first.app.lifecycleManager.listEvidence(), "configured-http");
    expect(record).toMatchObject({
      callId: "configured-http",
      callerNumberMasked: "+1***4567",
      calledNumber: "+18005550199",
      connectionRoute: "direct_sip",
      status: "failed",
      error: "provider_error",
      durationMs: 60_000,
      estimatedCostMicroUsd: 120_000,
      recordedAt: "2026-11-13T15:01:00.000Z",
    });
    expect(first.app.lifecycleManager.budgetSnapshot()).toMatchObject({ spentMicroUsd: 120_000, reservedMicroUsd: 0 });
    expect(await first.listing()).toEqual([record]);
    await first.app.stop();
    applications.splice(applications.indexOf(first.app), 1);
    const restarted = await startServer(dataDir, 240_000);
    expect(await restarted.listing()).toEqual([record]);
  });

  it("preserves in-memory evidence and operator pause without a data directory", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { app, cleanup, listing } = await startServer();
    (await admit(app, "memory-kept")).close();
    const record = await recordedEvidence(() => app.lifecycleManager.listEvidence(), "memory-kept");
    app.lifecycleManager.pauseAdmissions();
    vi.setSystemTime(new Date("2026-12-15T15:00:00.000Z"));
    const response = await cleanup();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      operationalRecordsRemoved: 0,
      operationalRecordsKept: 1,
      bookingRecordsRemoved: 0,
      bookingRecordsKept: 0,
    });
    expect(await listing()).toEqual([record]);
    expect(app.lifecycleManager.admissionsStatus()).toEqual({ paused: true, reason: "operator_paused" });
  });

  it("immediately lists retained outcomes and keeps a call finishing after cleanup durable", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const dataDir = temporaryDirectory();
    const { app, cleanup, listing } = await startServer(dataDir);
    (await admit(app, "durable-expired")).close();
    await recordedEvidence(() => app.lifecycleManager.listEvidence(), "durable-expired");
    vi.setSystemTime(new Date("2026-12-15T15:00:00.000Z"));
    const live = await admit(app, "durable-live");
    const budgetBefore = app.lifecycleManager.budgetSnapshot();
    const response = await cleanup();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ operationalRecordsRemoved: 1, operationalRecordsKept: 0 });
    expect(await listing()).toEqual([]);
    expect(app.lifecycleManager.budgetSnapshot()).toEqual(budgetBefore);
    expect(app.lifecycleManager.activeCallCount()).toBe(1);
    live.close();
    const record = await recordedEvidence(() => app.lifecycleManager.listEvidence(), "durable-live");
    expect(await listing()).toEqual([record]);
    expect(createCallEvidence({ dataDir }).list()).toEqual([record]);
  });

  it.each([OPERATIONAL_RECORDS_FILE, "smoke-evidence.jsonl"])(
    "returns 500 for later corruption in %s without changing the previous listing or refreshing pause",
    async (filename) => {
      const dataDir = temporaryDirectory();
      const { app, cleanup, listing } = await startServer(dataDir);
      (await admit(app, "before-corruption")).close();
      const record = await recordedEvidence(() => app.lifecycleManager.listEvidence(), "before-corruption");
      app.lifecycleManager.pauseAdmissions();
      writeFileSync(join(dataDir, "admission-pause.json"), '{"paused":false}\n');
      const path = join(dataDir, filename);
      const damaged = '{"callId":\n';
      writeFileSync(path, damaged);
      const response = await cleanup();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal_server_error" });
      expect(await listing()).toEqual([record]);
      expect(app.lifecycleManager.admissionsStatus()).toEqual({ paused: true, reason: "operator_paused" });
      expect(readFileSync(path, "utf8")).toBe(damaged);
    },
  );

  it("refreshes only operator pause after successful cleanup, treating missing or damaged pause state as false", async () => {
    const dataDir = temporaryDirectory();
    const { app, cleanup } = await startServer(dataDir);
    const path = join(dataDir, "admission-pause.json");
    for (const [state, paused] of [[true, true], [false, false], ["true", false]] as const) {
      writeFileSync(path, JSON.stringify({ paused: state }));
      expect((await cleanup()).status).toBe(200);
      expect(app.lifecycleManager.admissionsStatus().paused).toBe(paused);
    }
    for (const state of ["missing", "malformed", "unreadable"] as const) {
      app.lifecycleManager.pauseAdmissions();
      rmSync(path);
      if (state === "malformed") writeFileSync(path, "{");
      if (state === "unreadable") mkdirSync(path);
      expect((await cleanup()).status).toBe(200);
      expect(app.lifecycleManager.admissionsStatus()).toEqual({ paused: false });
      rmSync(path, { recursive: true, force: true });
    }
  });
});
