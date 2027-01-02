import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppointmentLedger } from "../src/calendar/appointment-ledger.js";
import { createAppointmentBooking, type BookingToolResult } from "../src/calendar/booking-tool.js";
import { createCalendarAvailabilityTool } from "../src/calendar/availability-tool.js";
import { createCallLifecycleManager } from "../src/lifecycle.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import {
  WEBHOOK_SECRET,
  fakeGoogleCalendar,
  openTelephoneSession,
  receiveAssistantResponse,
  recordedEvidence,
  TEST_EVENT_ID,
  TEST_OPERATION_ID,
  toolOutputs,
  toolRoundTrip,
} from "./helpers.js";

const REFERENCE_TIME = new Date("2026-09-07T14:00:00-04:00");
const ADA_READBACK = "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ten AM to ten thirty AM Eastern Time.";
const SELECTION = {
  primaryCalendarId: "primary",
  conflictCalendarIds: ["team"],
  updatedAt: "2026-09-07T00:00:00.000Z",
};

afterEach(() => vi.useRealTimers());

function createBookingManager(
  sockets: FakeRealtimeSocket[],
  google: ReturnType<typeof fakeGoogleCalendar>,
  fetchFn: typeof fetch = google.fetchFn,
  maxCallDurationMs?: number,
  referenceTime = REFERENCE_TIME,
) {
  const dataDir = mkdtempSync(join(tmpdir(), "scheduling-booking-call-"));
  const tokenProvider = { getAccessToken: async () => "test-access-token" };
  const booking = createAppointmentBooking({
    fetchFn,
    tokenProvider,
    selection: SELECTION,
    now: () => referenceTime,
    dataDir,
    createIds: () => ({ operationId: TEST_OPERATION_ID, eventId: TEST_EVENT_ID }),
    allowWrites: true,
  });
  const executions: Promise<BookingToolResult>[] = [];
  const manager = createCallLifecycleManager({
    webhookSecret: WEBHOOK_SECRET,
    apiKey: "test-xai-key",
    maxConcurrentCalls: 1,
    availabilityTool: createCalendarAvailabilityTool({
      fetchFn,
      tokenProvider,
      selection: SELECTION,
      now: () => referenceTime,
    }),
    booking: { ...booking, openCall(options) {
      const call = booking.openCall(options);
      return { ...call, execute(name, args) {
        const result = call.execute(name, args);
        executions.push(result);
        return result;
      } };
    } },
    connectWebSocket: (url, headers) => {
      const socket = new FakeRealtimeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    hangupCall: async () => undefined,
    referenceTime,
    maxCallDurationMs,
  });
  return { manager, booking, dataDir, executions };
}

describe("controlled inbound call with appointment booking", () => {
  it("books from a Grok Voice 3.0 spoken readback", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const referenceTime = new Date("2026-12-01T18:37:00Z");
    const { manager } = createBookingManager(sockets, google, undefined, undefined, referenceTime);
    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-spoken-readback",
      webhookId: "evt_spoken_readback",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Jordan Smith",
      callbackNumber: "+15551234567",
      callbackConfirmed: true,
      date: "2026-12-04",
      startTime: "14:00",
    });
    const proposed = toolOutputs(socket)[0] as { status: string; proposalId: string };
    expect(proposed.status).toBe("proposed");
    receiveAssistantResponse(socket, {
      responseId: "resp-spoken-readback",
      payloadTranscript:
        "I have a proposal for Jordan Smith, callback number plus one, five five five, one two three, four five six seven, on Friday, December fourth, twenty twenty-six, starting at two PM and ending at two thirty PM, Eastern Time. Would you like me to confirm this appointment?",
    });
    await toolRoundTrip(socket, "tool-confirm", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    socket.close();

    expect(toolOutputs(socket)[1]).toMatchObject({ status: "booked", eventExists: true });
    expect(google.writes).toHaveLength(1);
  });

  it("books from a readback streamed one word at a time with no final transcript", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const referenceTime = new Date("2026-12-01T18:37:00Z");
    const { manager } = createBookingManager(sockets, google, undefined, undefined, referenceTime);
    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-word-readback",
      webhookId: "evt_word_readback",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Jordan Smith",
      callbackNumber: "+15551234567",
      callbackConfirmed: true,
      date: "2026-12-04",
      startTime: "14:00",
    });
    const proposed = toolOutputs(socket)[0] as { proposalId: string; readback: string };
    const responseId = "resp-word-readback";
    for (const delta of proposed.readback.match(/\s*\S+/g) ?? []) {
      socket.receive({ type: "response.output_audio_transcript.delta", response_id: responseId, delta });
    }
    socket.receive({ type: "response.output_audio_transcript.done", response_id: responseId });
    receiveAssistantResponse(socket, { responseId });
    await toolRoundTrip(socket, "tool-confirm", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    socket.close();

    expect(toolOutputs(socket)[1]).toMatchObject({ status: "booked", eventExists: true });
    expect(google.writes).toHaveLength(1);
  });

  it("creates no event when the agent corrects the time after the readback, then books after a fresh one", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const referenceTime = new Date("2026-12-01T18:37:00Z");
    const { manager } = createBookingManager(sockets, google, undefined, undefined, referenceTime);
    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-corrected-readback",
      webhookId: "evt_corrected_readback",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Jordan Smith",
      callbackNumber: "+15551234567",
      callbackConfirmed: true,
      date: "2026-12-04",
      startTime: "14:00",
    });
    const proposed = toolOutputs(socket)[0] as { proposalId: string; readback: string };
    const confirmation = { confirmed: true, proposalId: proposed.proposalId };
    receiveAssistantResponse(socket, {
      responseId: "resp-corrected",
      transcriptDelta: `${proposed.readback}. Actually, it's twelve PM.`,
    });
    await toolRoundTrip(socket, "tool-confirm-corrected", "confirm_appointment", confirmation);
    expect(toolOutputs(socket)[1]).toMatchObject({
      status: "readback_incomplete",
      missingFields: ["startTime", "endTime"],
    });
    expect(google.writes).toEqual([]);

    receiveAssistantResponse(socket, { responseId: "resp-fresh", transcriptDelta: `${proposed.readback}.` });
    await toolRoundTrip(socket, "tool-confirm-fresh", "confirm_appointment", confirmation);
    socket.close();

    expect(toolOutputs(socket)[2]).toMatchObject({ status: "booked", eventExists: true });
    expect(google.writes).toHaveLength(1);
  });

  it("books one appointment through the telephone flow after explicit confirmation", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager, dataDir } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-1",
      webhookId: "evt_book_1",
      callerNumber: "+15550001111",
    });
    const update = socket.messageOfType("session.update") as {
      session: { tools: Array<{ name: string }>; instructions: string };
    };
    expect(update.session.tools.map((tool) => tool.name)).toEqual([
      "check_availability",
      "propose_appointment",
      "confirm_appointment",
    ]);
    expect(JSON.stringify(update.session)).not.toMatch(/transcription/i);
    expect(update.session.instructions.toLowerCase()).toContain("callback");
    expect(update.session.instructions.toLowerCase()).toContain("confirm");
    expect(update.session.instructions.toLowerCase()).toContain("do not request an email");
    expect(update.session.instructions.toLowerCase()).toContain("jacob will call");
    expect(update.session.instructions).toContain("Say the readback string from propose_appointment word for word");
    expect(update.session.instructions).toContain("give one fresh complete readback of the current proposal");
    expect(update.session.instructions).toContain("Never mention the system, a rejection, or internal checks to the caller");
    expect(update.session.instructions).toContain("If confirmation for the same proposal returns readback_incomplete again, apologize, say you cannot complete the booking right now, and invite the caller to try again later");

    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "555-123-9876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
      purpose: "Website review",
    });
    expect(google.writes).toEqual([]);
    const proposed = toolOutputs(socket)[0] as {
      status: string;
      fields: { callbackNumber: string; startTime: string; endTime: string };
    };
    expect(proposed.status).toBe("proposed");
    expect(proposed.fields.callbackNumber).toBe("+15551239876");
    expect(proposed.fields.startTime).toBe("10:00");
    expect(proposed.fields.endTime).toBe("10:30");

    // Delta and done are one streamed copy. That copy has to contain every
    // returned field, including purpose. The payload is a second copy.
    receiveAssistantResponse(socket, {
      responseId: "resp-readback-1",
      transcriptDelta: "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ",
      transcriptDone: "ten AM to ten thirty AM Eastern Time. Purpose: Website review.",
      payloadTranscript:
        "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ten AM to ten thirty AM Eastern Time. Purpose: Website review!",
    });
    await toolRoundTrip(socket, "tool-confirm", "confirm_appointment", {
      confirmed: true,
      proposalId: (proposed as { proposalId?: string }).proposalId,
    });
    socket.close();

    const confirmed = toolOutputs(socket)[1] as {
      status: string;
      eventExists: boolean;
      message: string;
    };
    expect(confirmed.status).toBe("booked");
    expect(confirmed.eventExists).toBe(true);
    expect(confirmed.message).toContain("Jacob will call");
    expect(google.writes).toHaveLength(1);
    expect(google.writes[0]?.body).toMatchObject({
      summary: "Appointment with Ada Lovelace",
      description: "Callback number: +15551239876\nPurpose: Website review",
      transparency: "opaque",
    });
    expect(google.writes[0]?.body).not.toHaveProperty("attendees");
    expect(google.writes[0]?.url).toContain("sendUpdates=none");

    const evidence = await recordedEvidence(() => manager.listEvidence(), "call-book-1");
    expect(evidence).toMatchObject({ status: "completed", toolRoundTrips: 2 });
    expect(evidence).not.toHaveProperty("audio");
    expect(JSON.stringify(evidence)).not.toContain("Ada Lovelace");
    expect(JSON.stringify(evidence)).not.toContain("15551239876");
    expect(JSON.stringify(evidence)).not.toContain("Website review");
    expect(evidence).not.toHaveProperty("transcript");
    const stored = readFileSync(join(dataDir, "bookings.jsonl"), "utf8");
    expect(stored).not.toContain("Ada Lovelace");
    expect(stored).not.toContain("15551239876");
    expect(stored).not.toContain("Website review");
    expect(stored).not.toContain("transcript");
  });

  it("creates no event when the caller disconnects before explicit confirmation", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-2",
      webhookId: "evt_book_2",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
    });
    socket.close();

    expect(google.writes).toEqual([]);
    const evidence = await recordedEvidence(() => manager.listEvidence(), "call-book-2");
    expect(evidence.status).toBe("completed");
  });

  it("leaves no durable booking behind when the caller disconnects before confirmation", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager, dataDir } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-no-confirm",
      webhookId: "evt_book_no_confirm",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
    });
    socket.close();

    expect(google.writes).toEqual([]);
    // Work without explicit confirmation never starts a calendar insertion,
    // so no pending or booked operation may survive the disconnect.
    expect(createAppointmentLedger({ dataDir }).hasRecords()).toBe(false);

    const evidence = await recordedEvidence(
      () => manager.listEvidence(),
      "call-book-no-confirm",
    );
    expect(evidence.status).toBe("completed");
  });

  it("creates no event when confirmation arrives before the readback turn finishes", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-interrupt",
      webhookId: "evt_book_interrupt",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
    });
    const proposed = toolOutputs(socket)[0] as { proposalId?: string };
    await toolRoundTrip(socket, "tool-confirm", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    socket.close();

    expect(toolOutputs(socket)[1]).toMatchObject({ status: "readback_incomplete" });
    expect(google.writes).toEqual([]);
  });

  it("creates no event when the assistant response is not a completed readback of the current proposal", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-not-readback",
      webhookId: "evt_book_not_readback",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
      purpose: "Website review",
    });
    const proposed = toolOutputs(socket)[0] as { proposalId?: string };

    // A different response already spoke the fields. This completed response did not.
    socket.receive({
      type: "response.output_audio_transcript.delta",
      response_id: "resp-other",
      delta:
        "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ten AM to ten thirty AM Eastern Time. Purpose: Website review.",
    });
    socket.receive({
      type: "conversation.item.input_audio_transcription.completed",
      transcript:
        "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ten AM to ten thirty AM Eastern Time. Purpose: Website review.",
    });
    receiveAssistantResponse(socket, {
      responseId: "resp-chatter",
      status: "completed",
      transcriptDelta: "I can help you find a time.",
      payloadTranscript: "Let me know what day works.",
    });
    await toolRoundTrip(socket, "tool-confirm", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    socket.close();

    expect(toolOutputs(socket)[1]).toMatchObject({ status: "readback_incomplete" });
    expect(google.writes).toEqual([]);
  });

  it("creates no event when the readback response did not complete", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-cancelled-readback",
      webhookId: "evt_book_cancelled_readback",
    });
    await toolRoundTrip(socket, "tool-propose", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
      purpose: "Website review",
    });
    const proposed = toolOutputs(socket)[0] as { proposalId?: string };
    receiveAssistantResponse(socket, {
      responseId: "resp-cut-off",
      status: "cancelled",
      transcriptDelta:
        "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ten AM to ten thirty AM Eastern Time. Purpose: Website review.",
      payloadTranscript:
        "Ada Lovelace, callback 555-123-9876, Friday, September eleventh, ten AM to ten thirty AM Eastern Time. Purpose: Website review.",
    });
    await toolRoundTrip(socket, "tool-confirm", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    socket.close();

    expect(toolOutputs(socket)[1]).toMatchObject({ status: "readback_incomplete" });
    expect(google.writes).toEqual([]);
  });

  it("requires a fresh readback after a material correction before writing", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-3",
      webhookId: "evt_book_3",
    });
    await toolRoundTrip(socket, "tool-1", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
    });
    receiveAssistantResponse(socket, {
      responseId: "resp-first-readback",
      transcriptDelta: ADA_READBACK,
    });
    await toolRoundTrip(socket, "tool-2", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15559876543",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "14:00",
    });
    const corrected = toolOutputs(socket)[1] as { proposalId?: string };
    await toolRoundTrip(socket, "tool-3", "confirm_appointment", {
      confirmed: true,
      proposalId: corrected.proposalId,
    });
    receiveAssistantResponse(socket, {
      responseId: "resp-old-readback",
      transcriptDelta: ADA_READBACK,
    });
    await toolRoundTrip(socket, "tool-4", "confirm_appointment", {
      confirmed: true,
      proposalId: corrected.proposalId,
    });
    receiveAssistantResponse(socket, {
      responseId: "resp-new-readback",
      transcriptDelta:
        "Ada Lovelace, callback 555-987-6543, Friday, September eleventh, two PM to two thirty PM Eastern Time.",
    });
    await toolRoundTrip(socket, "tool-5", "confirm_appointment", {
      confirmed: true,
      proposalId: corrected.proposalId,
    });
    socket.close();

    const outputs = toolOutputs(socket);
    expect(outputs[1]).toMatchObject({
      status: "proposed",
      fields: { callbackNumber: "+15559876543", startTime: "14:00" },
    });
    expect(outputs[2]).toMatchObject({ status: "readback_incomplete" });
    expect(outputs[3]).toMatchObject({ status: "readback_incomplete" });
    expect(outputs[4]).toMatchObject({ status: "booked", eventExists: true });
    expect(google.writes).toHaveLength(1);
    expect(google.writes[0]?.body).toMatchObject({
      description: "Callback number: +15559876543",
      start: { dateTime: "2026-09-11T14:00:00", timeZone: "America/New_York" },
    });
  });

  it.each(["disconnect", "cutoff"] as const)("durably completes an accepted write after %s mid-insert", async (ending) => {
    vi.useFakeTimers();
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    let reachedInsert!: () => void;
    const insertStarted = new Promise<void>((resolve) => { reachedInsert = resolve; });
    let releaseInsert!: () => void;
    const insertGate = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    const gatedFetch = (async (url: unknown, init?: unknown) => {
      const target = String(url);
      const method = (init as RequestInit | undefined)?.method ?? "GET";
      if (target.includes("/events") && method === "POST") {
        reachedInsert();
        await insertGate;
      }
      return google.fetchFn(target, init as RequestInit);
    }) as typeof fetch;
    const { manager, dataDir, executions } = createBookingManager(sockets, google, gatedFetch, 1000);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-disconnect",
      webhookId: "evt_book_disconnect",
    });
    socket.receive({ type: "response.function_call_arguments.done", call_id: "tool-1", name: "propose_appointment", arguments: JSON.stringify({
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
    }) });
    const proposed = await executions[0];
    if (proposed?.status !== "proposed") throw new Error("Expected Appointment proposal");
    receiveAssistantResponse(socket, {
      responseId: "resp-disconnect",
      payloadTranscript: ADA_READBACK,
    });
    socket.receive({
      type: "response.function_call_arguments.done",
      call_id: "tool-2",
      name: "confirm_appointment",
      arguments: JSON.stringify({ confirmed: true, proposalId: proposed.proposalId }),
    });
    await insertStarted;

    expect(
      createAppointmentLedger({ dataDir }).latestForOperation(TEST_OPERATION_ID)?.status,
    ).toBe("pending");

    if (ending === "disconnect") socket.close();
    else await vi.advanceTimersByTimeAsync(1000);
    const terminalMessageCount = socket.sent.length;
    releaseInsert();
    expect(await executions[1]).toMatchObject({
      status: "booked",
      operationId: TEST_OPERATION_ID,
      eventId: TEST_EVENT_ID,
      eventExists: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent).toHaveLength(terminalMessageCount);
    expect(google.writes).toHaveLength(1);

    // Booking completion has its own lifetime: the confirmed write lands in
    // durable storage even though the telephone connection already ended.
    const ledger = createAppointmentLedger({ dataDir });
    const numberHash = ledger.hashCallbackNumber("+15551239876")!;
    expect(ledger.operationsHoldingAppointment(numberHash, "")).toMatchObject([{
      operationId: TEST_OPERATION_ID,
      eventId: TEST_EVENT_ID,
      status: "booked",
    }]);

    const evidence = await recordedEvidence(() => manager.listEvidence(), "call-book-disconnect");
    expect(evidence.status).toBe("completed");
    // Evidence carries structured outcomes only: no caller speech, contact
    // details, audio, or transcripts.
    expect(JSON.stringify(evidence)).not.toContain("Ada Lovelace");
    expect(JSON.stringify(evidence)).not.toContain("15551239876");
    expect(evidence).not.toHaveProperty("audio");
    expect(evidence).not.toHaveProperty("transcript");
  });

  it("returns the same completed operation when the confirmation is repeated", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const google = fakeGoogleCalendar({});
    const { manager } = createBookingManager(sockets, google);

    const socket = await openTelephoneSession(sockets, manager, {
      callId: "call-book-4",
      webhookId: "evt_book_4",
    });
    await toolRoundTrip(socket, "tool-1", "propose_appointment", {
      callerName: "Ada Lovelace",
      callbackNumber: "+15551239876",
      callbackConfirmed: true,
      date: "2026-09-11",
      startTime: "10:00",
    });
    const proposed = toolOutputs(socket)[0] as { proposalId?: string };
    receiveAssistantResponse(socket, {
      responseId: "resp-repeat",
      transcriptDelta: ADA_READBACK,
    });
    await toolRoundTrip(socket, "tool-2", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    await toolRoundTrip(socket, "tool-3", "confirm_appointment", {
      confirmed: true,
      proposalId: proposed.proposalId,
    });
    socket.close();

    const outputs = toolOutputs(socket);
    expect(outputs[1]).toMatchObject({
      status: "booked",
      operationId: TEST_OPERATION_ID,
      eventId: TEST_EVENT_ID,
      eventExists: true,
    });
    expect(outputs[2]).toMatchObject({
      status: "booked",
      operationId: TEST_OPERATION_ID,
      eventId: TEST_EVENT_ID,
      eventExists: true,
    });
    expect(google.writes).toHaveLength(1);

    const evidence = await recordedEvidence(() => manager.listEvidence(), "call-book-4");
    expect(evidence.toolRoundTrips).toBe(3);
  });
});
