import { describe, expect, it } from "vitest";
import type { AppointmentProposal } from "../src/calendar/booking-proposal.js";
import { createBookingReadback } from "../src/calendar/booking-readback.js";
import { prepareSpokenReadback } from "../src/calendar/spoken-readback.js";

const PROPOSAL: AppointmentProposal = {
  proposalId: "proposal-1",
  callId: "call-1",
  callerName: "Ada Lovelace",
  callbackNumber: "+15551239876",
  date: "2026-09-11",
  startTime: "10:00",
  endTime: "10:30",
  timezone: "America/New_York",
};

const TEXT =
  "Ada Lovelace, 555-123-9876, Friday, September eleventh, 10:00 AM to 10:30 AM Eastern Time";

function covers(events: Record<string, unknown>[]): boolean {
  const readback = createBookingReadback();
  const fields = prepareSpokenReadback(PROPOSAL, new Date("2026-09-07T18:00:00Z")).fields;
  let missing: readonly string[] | undefined;
  for (const event of events) missing = readback.observe(event, fields);
  return missing?.length === 0;
}

describe("under-limit done transcript", () => {
  it("still covers Readback when the done transcript only restates the deltas", () => {
    const transcript = `${TEXT}${"x".repeat(1500 - TEXT.length)}`;
    const extended = `${transcript}${"y".repeat(10)}`;
    expect(transcript).toHaveLength(1500);
    expect(extended).toHaveLength(1510);
    expect(extended.includes(transcript)).toBe(true);
    expect(covers([
      { type: "response.output_audio_transcript.delta", response_id: "long", delta: transcript },
      { type: "response.output_audio_transcript.done", response_id: "long", transcript: extended },
      { type: "response.done", response: { id: "long", status: "completed" } },
    ])).toBe(true);
  });

  it("still covers Readback when the done transcript is a one-character edit of the deltas", () => {
    const transcript = `${TEXT}${"x".repeat(1500 - TEXT.length)}`;
    const edited = `${transcript.slice(0, -1)}y`;
    expect(transcript).toHaveLength(1500);
    expect(edited).toHaveLength(1500);
    expect(transcript.includes(edited)).toBe(false);
    expect(edited.includes(transcript)).toBe(false);
    expect(covers([
      { type: "response.output_audio_transcript.delta", response_id: "edit", delta: transcript },
      { type: "response.output_audio_transcript.done", response_id: "edit", transcript: edited },
      { type: "response.done", response: { id: "edit", status: "completed" } },
    ])).toBe(true);
  });
});
