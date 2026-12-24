import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { computeWebhookSignature } from "../src/admission.js";
import { billingPeriodId, BUDGET_LEDGER_FILE } from "../src/budget.js";
import { createAppointmentLedger } from "../src/calendar/appointment-ledger.js";
import type { StructuredCallEvidence } from "../src/evidence.js";
import type { CallLifecycleManager } from "../src/lifecycle.js";
import type { BookingTool } from "../src/session.js";
import type { FakeRealtimeSocket } from "./fake-socket.js";
import type { AppointmentBookingCall, BookingToolResult } from "../src/calendar/booking-tool.js";
import { createBookingReadback, type ReadbackFields } from "../src/calendar/booking-readback.js";

export const WEBHOOK_SECRET = "whsec_dGVzdHNlY3JldGZvcnNpZ25pbmd3ZWI=";
export const REQUIRED_MODEL = "grok-voice-3.0";
export const TEST_EVENT_ID = "0123456789abcdef0123456789abcdef";
export const TEST_OPERATION_ID = "fedcba9876543210fedcba9876543210";

export function incomingCallPayload(options: {
  callId: string;
  callerNumber?: string;
  calledNumber?: string;
}): string {
  return JSON.stringify({
    object: "event",
    id: `evt_${options.callId}`,
    type: "realtime.call.incoming",
    created_at: 1_750_000_000,
    data: {
      call_id: options.callId,
      sip_headers: [
        { name: "From", value: options.callerNumber ?? "+15551234567" },
        { name: "To", value: options.calledNumber ?? "+18005550199" },
      ],
      metadata: {},
    },
  });
}

export function signedHeaders(
  rawBody: string,
  options: { webhookId: string; secret?: string; timestamp?: string } = {
    webhookId: "msg_1",
  },
): { id: string; timestamp: string; signature: string; rawBody: string } {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000).toString();
  const secret = options.secret ?? WEBHOOK_SECRET;
  return {
    id: options.webhookId,
    timestamp,
    signature: computeWebhookSignature(secret, options.webhookId, timestamp, rawBody),
    rawBody,
  };
}

export function seedPendingAppointmentRecovery(
  dataDir: string,
  reconcileStatus: () => string | Promise<string>,
): BookingTool {
  const operationId = "op-interrupted";
  const eventId = "event-interrupted";
  createAppointmentLedger({ dataDir }).record({
    operationId,
    eventId,
    callId: "call-interrupted",
    proposalId: "proposal-interrupted",
    calendarId: "primary",
    startUtc: "2026-11-20T15:00:00.000Z",
    status: "pending",
  });
  writeFileSync(join(dataDir, BUDGET_LEDGER_FILE), JSON.stringify({
    periodId: billingPeriodId(new Date()),
    spentMicroUsd: 0,
    reservations: {},
  }));
  return {
    definitions: () => [],
    openCall: () => ({ execute: async () => ({}), observe() {}, close() {} }),
    reconcileUnresolvedOperations: async () => [{
      operationId,
      eventId,
      status: await reconcileStatus(),
      eventExists: true,
    }],
  };
}

export async function recordedEvidence(
  listEvidence: () => readonly StructuredCallEvidence[],
  callId: string,
  timeoutMs = 1000,
): Promise<StructuredCallEvidence> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = listEvidence().find((entry) => entry.callId === callId);
    if (found) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for evidence ${callId}`);
}

export function fakeGoogleCalendar(options: {
  readonly eventId?: string;
  readonly freeBusy?: unknown;
  readonly freeBusyStatus?: number;
}): {
  fetchFn: typeof fetch;
  writes: Array<{ url: string; body: { [key: string]: unknown } }>;
} {
  const eventId = options.eventId ?? TEST_EVENT_ID;
  const writes: Array<{ url: string; body: { [key: string]: unknown } }> = [];
  const emptyDay = {
    calendars: { primary: { busy: [] }, team: { busy: [] } },
  };
  const fetchFn = (async (url: unknown, init?: unknown) => {
    const target = String(url);
    const method = (init as RequestInit | undefined)?.method ?? "GET";
    if (target.includes("/freeBusy")) {
      return new Response(JSON.stringify(options.freeBusy ?? emptyDay), {
        status: options.freeBusyStatus ?? 200,
      });
    }
    if (target.includes("/events") && method === "POST") {
      const body = JSON.parse(String((init as RequestInit).body)) as { [key: string]: unknown };
      writes.push({ url: target, body });
      return new Response(JSON.stringify({ id: eventId, summary: "insert-response-not-proof" }), {
        status: 200,
      });
    }
    if (target.includes(`/events/${eventId}`) && method === "GET") {
      const inserted = writes[writes.length - 1]?.body;
      // No insert was accepted, so the event is absent. A hollow 200 would
      // look like a stored event that fails the approved shape.
      if (!inserted) {
        return new Response("{}", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: eventId,
          status: "confirmed",
          summary: inserted.summary,
          description: inserted.description,
          start: inserted.start,
          end: inserted.end,
          transparency: inserted.transparency,
          reminders: inserted.reminders,
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected request ${method} ${target}`);
  }) as typeof fetch;
  return { fetchFn, writes };
}

export async function openTelephoneSession(
  sockets: FakeRealtimeSocket[],
  manager: CallLifecycleManager,
  options: { callId: string; webhookId: string; callerNumber?: string },
): Promise<FakeRealtimeSocket> {
  const payload = incomingCallPayload({
    callId: options.callId,
    callerNumber: options.callerNumber,
  });
  const response = await manager.handleWebhook(
    signedHeaders(payload, { webhookId: options.webhookId }),
  );
  if (response.statusCode !== 200) {
    throw new Error(`Expected admitted call, got ${response.statusCode}`);
  }
  const socket = sockets[0];
  if (!socket) {
    throw new Error("Expected a realtime socket after admission");
  }
  socket.receive({ type: "session.created", session: { model: REQUIRED_MODEL } });
  socket.receive({
    type: "session.updated",
    session: { model: REQUIRED_MODEL, reasoning: { effort: "high" } },
  });
  return socket;
}

export function assistantItemId(responseId: string, source: "stream" | "payload"): string {
  return source === "stream" ? `${responseId}-msg` : `${responseId}-item`;
}

/**
 * One provider assistant response. Transcript text from
 * `response.output_audio_transcript` events stays separate from transcript
 * text on the completed response payload, matching the two places the
 * Readback verifier is allowed to read.
 */
export function assistantResponseEvents(
  options: {
    responseId: string;
    status?: string;
    transcriptDelta?: string;
    transcriptDone?: string;
    payloadTranscript?: string;
  },
): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  if (options.transcriptDelta) {
    events.push({
      type: "response.output_audio_transcript.delta",
      response_id: options.responseId,
      item_id: assistantItemId(options.responseId, "stream"),
      delta: options.transcriptDelta,
    });
  }
  if (options.transcriptDone !== undefined) {
    events.push({
      type: "response.output_audio_transcript.done",
      response_id: options.responseId,
      item_id: assistantItemId(options.responseId, "stream"),
      transcript: options.transcriptDone,
    });
  }
  const payloadTranscript = options.payloadTranscript ?? "";
  events.push({
    type: "response.done",
    response: {
      id: options.responseId,
      object: "realtime.response",
      status: options.status ?? "completed",
      ...(payloadTranscript
        ? {
            output: [
              {
                id: assistantItemId(options.responseId, "payload"),
                type: "message",
                role: "assistant",
                content: [{ type: "output_audio", transcript: payloadTranscript }],
              },
            ],
          }
        : {}),
    },
  });
  return events;
}

export function receiveAssistantResponse(
  socket: FakeRealtimeSocket,
  options: Parameters<typeof assistantResponseEvents>[0],
): void {
  for (const event of assistantResponseEvents(options)) {
    socket.receive(event);
  }
}

/** Speak the returned Readback through the same events production observes. */
export function completeReadback(
  call: AppointmentBookingCall,
  proposed: BookingToolResult,
): void {
  if (proposed.status !== "proposed") {
    throw new Error("Expected a successful Appointment proposal");
  }
  for (const event of assistantResponseEvents({
    responseId: "test-readback",
    transcriptDelta: proposed.readback,
  })) {
    call.observe(event);
  }
}

export const READBACK_FIELDS: ReadbackFields = {
  callerName: "Ada Lovelace",
  callbackNumber: "+15551239876",
  date: "2026-09-11",
  startTime: "10:00",
  endTime: "10:30",
  timezone: "America/New_York",
};

export const READBACK_REFERENCE_TIME = new Date("2026-09-07T18:00:00Z");

export function createReadbackWithTarget(fields = READBACK_FIELDS) {
  const readback = createBookingReadback();
  const installed = readback.installTarget(fields, READBACK_REFERENCE_TIME);
  if (installed.status === "invalid") throw new Error(installed.message);
  return readback;
}

export function coversReadback(events: readonly Record<string, unknown>[], fields = READBACK_FIELDS): boolean {
  const readback = createReadbackWithTarget(fields);
  const handle = readback.openObservation();
  for (const [index, event] of events.entries()) {
    handle.observe(event);
    if (index < events.length - 1) {
      expect(readback.missingFields()).not.toEqual([]);
    }
  }
  return readback.missingFields()?.length === 0;
}


export async function toolRoundTrip(
  socket: FakeRealtimeSocket,
  toolCallId: string,
  name: string,
  args: unknown,
): Promise<void> {
  socket.receive({
    type: "response.function_call_arguments.done",
    call_id: toolCallId,
    name,
    arguments: JSON.stringify(args),
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
}

export function toolOutputs(socket: FakeRealtimeSocket): Array<{ [key: string]: unknown }> {
  return socket.sent
    .filter(
      (entry): entry is { type: string; item: { output: string } } =>
        typeof entry === "object" &&
        entry !== null &&
        "type" in entry &&
        entry.type === "conversation.item.create",
    )
    .map((entry) => JSON.parse(entry.item.output) as { [key: string]: unknown });
}
