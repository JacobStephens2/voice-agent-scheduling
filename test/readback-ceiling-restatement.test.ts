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

const SPOKEN =
  "Ada Lovelace, 555-123-9876, Friday, September eleventh, 10:00 AM to 10:30 AM Eastern Time";

function observeCopies(count: number, transcript: string): number {
  const readback = createBookingReadback();
  readback.observe({
    type: "response.output_audio_transcript.delta",
    response_id: "ceiling",
    delta: "x".repeat(2000),
  }, undefined);
  const started = performance.now();
  for (let index = 0; index < count; index += 1) {
    readback.observe({
      type: "response.output_audio_transcript.done",
      response_id: "ceiling",
      transcript,
    }, undefined);
  }
  return performance.now() - started;
}

describe("Readback ceiling restatement", () => {
  it.each([
    {
      scenario: "keeps the prior witness when the first small edit would replace the suffix over the ceiling",
      distinctEdit: false,
      missing: ["purpose"],
    },
    {
      scenario: "reports every field missing after a distinct over-ceiling suffix edit",
      distinctEdit: true,
      missing: ["callerName", "callbackNumber", "date", "startTime", "endTime", "timezone", "purpose"],
    },
  ])("$scenario", ({ distinctEdit, missing }) => {
    const purpose = "Website review";
    const fields = prepareSpokenReadback(
      { ...PROPOSAL, purpose },
      new Date("2026-09-07T18:00:00Z"),
    ).fields;
    const readback = createBookingReadback();
    const delta = `${SPOKEN} `.padEnd(950, "x");
    const suffix = `!${delta}`;
    // The first done event fits beside the delta. Each revision keeps that
    // suffix and edits only the preceding text, so replacing the suffix would overflow.
    const revisedPrefix = `${delta.slice(0, -purpose.length - 2)} ${purpose} `;
    const doneEvent = (transcript: string) => ({
      type: "response.output_audio_transcript.done",
      response_id: "suffix",
      transcript,
    });
    readback.observe({
      type: "response.output_audio_transcript.delta", response_id: "suffix", delta,
    }, fields);
    readback.observe(doneEvent(suffix), fields);
    readback.observe(doneEvent(`${revisedPrefix}${suffix}`), fields);
    if (distinctEdit) {
      readback.observe(doneEvent(`${revisedPrefix}!${suffix}`), fields);
    }
    expect(readback.observe({
      type: "response.done",
      response: {
        id: "suffix",
        status: "completed",
        output: distinctEdit ? [{ content: [{ transcript: `${SPOKEN}. ${purpose}.` }] }] : [],
      },
    }, fields)).toEqual(missing);
  });

  it("does not repeat edit-distance work for done transcripts that only restate the ceiling", () => {
    observeCopies(1, "x".repeat(2000));
    const equalOnce = observeCopies(1, "x".repeat(2000));
    const equalMany = observeCopies(12, "x".repeat(2000));
    expect(equalMany).toBeLessThan(equalOnce * 3 + 40);

    const edited = `y${"x".repeat(1999)}`;
    observeCopies(1, edited);
    const editOnce = observeCopies(1, edited);
    const editMany = observeCopies(12, edited);
    expect(editMany).toBeLessThan(editOnce * 3 + 40);

    const distinct = (index: number) => `${String.fromCharCode(97 + index)}${"x".repeat(1999)}`;
    observeCopies(1, distinct(0));
    const distinctOnce = observeCopies(1, distinct(0));
    const distinctStarted = performance.now();
    {
      const readback = createBookingReadback();
      const seeded = "x".repeat(2000);
      readback.observe({
        type: "response.output_audio_transcript.delta",
        response_id: "ceiling",
        delta: seeded,
      }, undefined);
      for (let index = 0; index < 12; index += 1) {
        readback.observe({
          type: "response.output_audio_transcript.done",
          response_id: "ceiling",
          transcript: distinct(index),
        }, undefined);
      }
    }
    const distinctMany = performance.now() - distinctStarted;
    expect(distinctMany).toBeLessThan(distinctOnce * 3 + 40);

    const transcript = `${SPOKEN}${"x".repeat(1500 - SPOKEN.length)}`;
    const readback = createBookingReadback();
    const fields = prepareSpokenReadback(PROPOSAL, new Date("2026-09-07T18:00:00Z")).fields;
    readback.observe({
      type: "response.output_audio_transcript.delta",
      response_id: "long",
      delta: transcript,
    }, fields);
    const sameEdit = `${transcript.slice(0, -1)}y`;
    readback.observe({
      type: "response.output_audio_transcript.done",
      response_id: "long",
      transcript: sameEdit,
    }, fields);
    for (let index = 0; index < 11; index += 1) {
      readback.observe({
        type: "response.output_audio_transcript.done",
        response_id: "long",
        transcript: sameEdit,
      }, fields);
    }
    expect(readback.observe({
      type: "response.done",
      response: { id: "long", status: "completed" },
    }, fields)).toEqual([]);
  });
});
