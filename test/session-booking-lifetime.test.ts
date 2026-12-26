import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppointmentBooking, type AppointmentBookingCall } from "../src/calendar/booking-tool.js";
import { connectProductionRealtimeSocket } from "../src/lifecycle.js";
import { runTelephoneSession } from "../src/session.js";
import { createSyntheticAvailabilityTool } from "../src/synthetic-calendar.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import { completeReadback } from "./helpers.js";

afterEach(() => vi.useRealTimers());

describe("Scheduling call closes its Appointment booking interface", () => {
  it("resolves a Telephone session startup failure when opening Appointment booking throws and hangup rejects", async () => {
    const setupError = new Error("Appointment setup failed");
    const hangups: string[] = [];
    const callId = "call-startup-failure";
    const connectWebSocket = vi.fn(() => { throw new Error("Unexpected Telephone socket"); });
    const finished = runTelephoneSession({
      callId,
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      booking: {
        definitions: () => [],
        openCall() { throw setupError; },
      },
      connectWebSocket,
      async hangupCall(id) {
        hangups.push(id);
        throw new Error("Provider hangup rejected");
      },
    });

    await expect(finished).resolves.toMatchObject({
      status: "failed",
      error: "Coordinator unhandled error",
      durationMs: 0,
      toolRoundTrips: 0,
    });
    expect(connectWebSocket).not.toHaveBeenCalled();
    await setImmediate();
    expect(hangups).toEqual([callId]);
  });

  it.each(["connection failure", "provider failure", "socket error", "socket closure", "duration cutoff", "model failure"] as const)(
    "seals the call on %s", async (ending) => {
      vi.useFakeTimers();
      const booking = createAppointmentBooking({
        now: () => new Date("2026-09-07T14:00:00-04:00"),
        credentials: null,
        selection: null,
        dataDir: mkdtempSync(join(tmpdir(), "scheduling-session-lifetime-")),
      });
      let call: AppointmentBookingCall | undefined;
      const socket = new FakeRealtimeSocket("test-socket", {});
      const finished = runTelephoneSession({
        callId: "session-lifetime",
        apiKey: "test-key",
        availabilityTool: createSyntheticAvailabilityTool(),
        maxDurationMs: 1000,
        warningLeadMs: 100,
        booking: { ...booking, openCall(options) {
          call = booking.openCall(options);
          return call;
        } },
        connectWebSocket: () => {
          if (ending === "connection failure") throw new Error("connection failed");
          return socket;
        },
      });
      if (!call) throw new Error("Expected booking to open before connection");
      const args = {
        callerName: "Ada Lovelace", callbackNumber: "+15551239876", callbackConfirmed: true,
        date: "2026-09-11", startTime: "10:00",
      };
      const proposed = await call.execute("propose_appointment", args);
      if (ending !== "connection failure") completeReadback(call, proposed);
      switch (ending) {
        case "provider failure": socket.receive({ type: "error", error: "provider failed" }); break;
        case "socket error": socket.fail("socket failed"); break;
        case "socket closure": socket.close(); break;
        case "model failure": socket.receive({ type: "session.created", session: { model: "unexpected-model" } }); break;
        case "duration cutoff": await vi.advanceTimersByTimeAsync(1000); break;
      }
      expect((await finished).status).toBe(ending === "socket closure" || ending === "duration cutoff" ? "completed" : "failed");
      expect(await call.execute("propose_appointment", args)).toEqual({ status: "invalid", message: "This scheduling call has ended." });
      expect(await call.execute("confirm_appointment", { confirmed: true, proposalId: "proposalId" in proposed ? proposed.proposalId : undefined })).toEqual({
        status: "readback_incomplete", missingFields: [], message: "This scheduling call has ended.",
      });
    },
  );
});

function noticeText(data: string): string | undefined {
  const parsed = JSON.parse(data) as { item?: { content?: Array<{ text?: string }> } };
  return parsed.item?.content?.[0]?.text;
}

class CutoffNoticeFailingSocket extends FakeRealtimeSocket {
  override send(data: string): void {
    const text = noticeText(data);
    if (text?.includes("limit is reached")) {
      throw new Error("cutoff notice failed");
    }
    super.send(data);
  }
}

function receiveAvailabilityCall(socket: FakeRealtimeSocket, toolCallId: string): void {
  socket.receive({
    type: "response.function_call_arguments.done",
    name: "check_availability",
    call_id: toolCallId,
    arguments: "{}",
  });
}

describe("Telephone session finishes a caught callback failure", () => {
  it("closes acquired resources when listener registration fails and retains that failure", async () => {
    vi.useFakeTimers();
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const register = socket.on.bind(socket);
    vi.spyOn(socket, "on").mockImplementation((event, listener) => {
      if (event === "message") {
        throw new Error("Cannot register message listener");
      }
      register(event, listener);
    });
    const closeSocket = vi.spyOn(socket, "close");
    const closeBooking = vi.fn(() => { throw new Error("Private Appointment cleanup failure"); });
    const hangupCall = vi.fn(() => new Promise<void>(() => {}));

    const finished = runTelephoneSession({
      callId: "call-listener-failure",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      booking: {
        definitions: () => [],
        openCall: () => ({ execute() {}, observe() {}, close: closeBooking }),
      },
      connectWebSocket: () => socket,
      hangupCall,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(finished).resolves.toMatchObject({
      status: "failed",
      error: "WebSocket error: Cannot register message listener",
      toolRoundTrips: 0,
      hangupSucceeded: false,
    });
    expect(closeBooking).toHaveBeenCalledTimes(1);
    expect(hangupCall).toHaveBeenCalledExactlyOnceWith("call-listener-failure");
    expect(closeSocket).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { phase: "connect", error: "Failed to connect websocket", socketCloses: 0 },
    { phase: "listener registration", error: "WebSocket error", socketCloses: 1 },
    { phase: "cutoff notice", error: "WebSocket error", socketCloses: 1 },
  ])("cleans up when $phase throws a value that cannot be formatted", async ({ phase, error, socketCloses }) => {
    vi.useFakeTimers();
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const closeSocket = vi.spyOn(socket, "close");
    const closeBooking = vi.fn();
    const hangupCall = vi.fn(async () => {});
    const socketFailure = Object.assign(Object.create(null), { code: "SOCKET_FAILURE" });

    if (phase === "listener registration") {
      vi.spyOn(socket, "on").mockImplementationOnce(() => { throw socketFailure; });
    }
    if (phase === "cutoff notice") {
      const send = socket.send.bind(socket);
      vi.spyOn(socket, "send").mockImplementation((data) => {
        if (noticeText(data)?.includes("limit is reached")) {
          throw socketFailure;
        }
        send(data);
      });
    }
    const finished = runTelephoneSession({
      callId: "call-opaque-socket-error",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      booking: {
        definitions: () => [],
        openCall: () => ({ execute() {}, observe() {}, close: closeBooking }),
      },
      connectWebSocket: () => {
        if (phase === "connect") {
          throw socketFailure;
        }
        return socket;
      },
      hangupCall,
      maxDurationMs: 1_000,
      warningLeadMs: 100,
    });

    if (phase === "cutoff notice") {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(await finished).toMatchObject({ status: "failed", error });
    expect(closeBooking).toHaveBeenCalledTimes(1);
    expect(hangupCall).toHaveBeenCalledExactlyOnceWith("call-opaque-socket-error");
    expect(closeSocket).toHaveBeenCalledTimes(socketCloses);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finishes as failed when an active scheduling tool rejects", async () => {
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const finished = runTelephoneSession({
      callId: "call-tool-failure",
      apiKey: "test-key",
      availabilityTool: {
        ...createSyntheticAvailabilityTool(),
        async execute() { throw new Error("Private scheduling tool failure"); },
      },
      connectWebSocket: () => socket,
    });

    receiveAvailabilityCall(socket, "tool-failure");
    expect(await finished).toMatchObject({
      status: "failed",
      error: "Scheduling tool failed",
      toolRoundTrips: 0,
    });
    expect(socket.sent).toEqual([]);
  });

  it("records a provider error event as Provider error without the provider payload", async () => {
    const payload = "caller callback +15551239876 and private speech";
    const hangups: string[] = [];
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const finished = runTelephoneSession({
      callId: "call-provider-error",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      connectWebSocket: () => socket,
      async hangupCall(id) {
        hangups.push(id);
      },
    });
    socket.receive({ type: "error", error: { message: payload, transcript: payload } });
    const outcome = await finished;
    expect(outcome).toMatchObject({ status: "failed", error: "Provider error" });
    expect(JSON.stringify(outcome)).not.toContain(payload);
    expect(JSON.stringify(outcome)).not.toContain("transcript");
    await setImmediate();
    expect(hangups).toEqual(["call-provider-error"]);
  });

  it("finishes the Scheduling call as failed when the duration cutoff notice cannot be sent", async () => {
    vi.useFakeTimers();
    const hangups: string[] = [];
    const socket = new CutoffNoticeFailingSocket("wss://example.test", {});
    const finished = runTelephoneSession({
      callId: "call-cutoff-notice",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      maxDurationMs: 1_000,
      warningLeadMs: 100,
      connectWebSocket: () => socket,
      async hangupCall(id) {
        hangups.push(id);
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await finished;
    expect(outcome).toMatchObject({
      status: "failed",
      error: "WebSocket error: cutoff notice failed",
    });
    await setImmediate();
    expect(hangups).toEqual(["call-cutoff-notice"]);
  });

  it("finishes the Scheduling call as failed when the duration warning cannot be sent", async () => {
    vi.useFakeTimers();
    const hangups: string[] = [];
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    socket.send = () => {
      throw new Error("warning send failed");
    };
    const finished = runTelephoneSession({
      callId: "call-warning-send",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      maxDurationMs: 1_000,
      warningLeadMs: 100,
      connectWebSocket: () => socket,
      async hangupCall(id) {
        hangups.push(id);
      },
    });
    await vi.advanceTimersByTimeAsync(900);
    const outcome = await finished;
    expect(outcome).toMatchObject({
      status: "failed",
      error: "WebSocket error: warning send failed",
    });
    await setImmediate();
    expect(hangups).toEqual(["call-warning-send"]);
  });

  it("finishes the Scheduling call as failed when handling a provider message throws", async () => {
    const hangups: string[] = [];
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const finished = runTelephoneSession({
      callId: "call-message-throw",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      booking: {
        definitions: () => [],
        openCall: () => ({
          execute() {
            return {};
          },
          close() {},
          observe() {
            throw new Error("transcript observe failed");
          },
        }),
      },
      connectWebSocket: () => socket,
      async hangupCall(id) {
        hangups.push(id);
      },
    });
    socket.receive({ type: "response.output_audio_transcript.delta", delta: "hello" });
    const outcome = await finished;
    expect(outcome).toMatchObject({
      status: "failed",
      error: "WebSocket error: transcript observe failed",
    });
    await setImmediate();
    expect(hangups).toEqual(["call-message-throw"]);
  });

  it("finishes as a websocket error when the realtime upgrade does not complete", async () => {
    const connections: Array<{ destroy(): void }> = [];
    const server = createServer((connection) => {
      connections.push(connection);
      connection.on("error", () => {});
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    const hangups: string[] = [];
    try {
      const outcome = await runTelephoneSession({
        callId: "call-handshake-timeout",
        apiKey: "test-key",
        availabilityTool: createSyntheticAvailabilityTool(),
        maxDurationMs: 60_000,
        warningLeadMs: 1_000,
        connectWebSocket: () =>
          connectProductionRealtimeSocket(`ws://127.0.0.1:${address.port}/`, {
            Authorization: "Bearer test-key",
          }),
        async hangupCall(id) {
          hangups.push(id);
        },
      });
      expect(outcome).toMatchObject({
        status: "failed",
        error: "WebSocket error: Opening handshake has timed out",
      });
      await setImmediate();
      expect(hangups).toEqual(["call-handshake-timeout"]);
    } finally {
      for (const connection of connections) connection.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }, 20_000);
});

describe("Telephone session stops processing at termination", () => {
  it.each([
    { ending: "disconnect", status: "completed", error: undefined },
    { ending: "provider error", status: "failed", error: "Provider error" },
    { ending: "cutoff", status: "completed", error: "duration_limit_reached" },
  ])("ignores new messages and delayed tool settlements after $ending", async ({ ending, status, error }) => {
    vi.useFakeTimers();
    let resolveTool!: (value: unknown) => void;
    let rejectTool!: (reason: Error) => void;
    const success = new Promise((resolve) => { resolveTool = resolve; });
    const failure = new Promise((_resolve, reject) => { rejectTool = reject; });
    const execute = vi.fn().mockReturnValueOnce(success).mockReturnValueOnce(failure);
    const observe = vi.fn();
    const closeBooking = vi.fn();
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const finished = runTelephoneSession({
      callId: "call-late-events",
      apiKey: "test-key",
      availabilityTool: { ...createSyntheticAvailabilityTool(), execute },
      booking: {
        definitions: () => [],
        openCall: () => ({ execute() {}, observe, close: closeBooking }),
      },
      connectWebSocket: () => socket,
      maxDurationMs: 1_000,
      warningLeadMs: 100,
    });
    receiveAvailabilityCall(socket, "tool-in-flight-success");
    receiveAvailabilityCall(socket, "tool-in-flight-error");
    expect(execute).toHaveBeenCalledTimes(2);

    if (ending === "disconnect") socket.close();
    if (ending === "provider error") socket.receive({ type: "error" });
    if (ending === "cutoff") await vi.advanceTimersByTimeAsync(1_000);
    const terminalMessageCount = socket.sent.length;
    const outcome = await finished;

    receiveAvailabilityCall(socket, "tool-delivered-late");
    socket.receive({ type: "response.output_audio_transcript.delta", delta: "late speech" });
    socket.receive({ type: "response.done" });
    resolveTool({ status: "available" });
    rejectTool(new Error("Tool rejected after termination"));
    await vi.advanceTimersByTimeAsync(0);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(observe).not.toHaveBeenCalled();
    expect(closeBooking).toHaveBeenCalledTimes(1);
    expect(socket.sent).toHaveLength(terminalMessageCount);
    expect(outcome).toMatchObject({ status, error, toolRoundTrips: 0 });
  });

  it("claims the cutoff before sending its notice even when the socket calls back synchronously", async () => {
    vi.useFakeTimers();
    const availability = createSyntheticAvailabilityTool();
    const execute = vi.spyOn(availability, "execute");
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const send = socket.send.bind(socket);
    vi.spyOn(socket, "send").mockImplementation((data) => {
      send(data);
      if (noticeText(data)?.includes("limit is reached")) {
        receiveAvailabilityCall(socket, "tool-during-cutoff-notice");
        socket.close();
        socket.fail("socket event after cutoff");
      }
    });
    const hangupCall = vi.fn(async () => {});
    const finished = runTelephoneSession({
      callId: "call-reentrant-cutoff",
      apiKey: "test-key",
      availabilityTool: availability,
      connectWebSocket: () => socket,
      hangupCall,
      maxDurationMs: 1_000,
      warningLeadMs: 100,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await finished).toMatchObject({
      status: "completed",
      error: "duration_limit_reached",
      toolRoundTrips: 0,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(hangupCall).toHaveBeenCalledExactlyOnceWith("call-reentrant-cutoff");
    expect(socket.sent).toHaveLength(3);
  });

  it("forwards an earning-item cutoff to Readback observation", async () => {
    const observe = vi.fn();
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const finished = runTelephoneSession({
      callId: "call-readback-cutoff",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      booking: {
        definitions: () => [],
        openCall: () => ({
          execute() {
            return {};
          },
          observe,
          close() {},
        }),
      },
      connectWebSocket: () => socket,
    });
    const cleared = { type: "output_audio_buffer.cleared", response_id: "resp-readback" };
    const truncated = {
      type: "conversation.item.truncated",
      item_id: "item-readback",
      content_index: 0,
      audio_end_ms: 800,
    };
    socket.receive(cleared);
    socket.receive(truncated);
    socket.receive({ type: "input_audio_buffer.speech_started", item_id: "item-caller" });
    socket.close();
    await finished;
    expect(observe.mock.calls).toEqual([[cleared], [truncated]]);
  });

  it.each(["duration warning", "tool reply"] as const)("stops a %s when the first write closes the socket", async (delivery) => {
    vi.useFakeTimers();
    const socket = new FakeRealtimeSocket("wss://example.test", {});
    const send = socket.send.bind(socket);
    vi.spyOn(socket, "send").mockImplementationOnce((data) => {
      send(data);
      socket.close();
    });
    const finished = runTelephoneSession({
      callId: "call-reentrant-close",
      apiKey: "test-key",
      availabilityTool: createSyntheticAvailabilityTool(),
      connectWebSocket: () => socket,
      maxDurationMs: 1_000,
      warningLeadMs: 100,
    });

    if (delivery === "duration warning") await vi.advanceTimersByTimeAsync(900);
    else receiveAvailabilityCall(socket, "tool-closes-on-reply");

    expect(await finished).toMatchObject({
      status: "completed",
      toolRoundTrips: delivery === "tool reply" ? 1 : 0,
    });
    expect(socket.sent).toHaveLength(1);
  });
});
