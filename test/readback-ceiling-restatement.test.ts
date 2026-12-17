import { describe, expect, it } from "vitest";
import { createReadbackWithTarget, READBACK_FIELDS } from "./helpers.js";

const SPOKEN =
  "Ada Lovelace, 555-123-9876, Friday, September eleventh, 10:00 AM to 10:30 AM Eastern Time";

function observeCopies(count: number, transcript: string): number {
  const handle = createReadbackWithTarget().openObservation();
  handle.observe({
    type: "response.output_audio_transcript.delta",
    response_id: "ceiling",
    delta: "x".repeat(2000),
  });
  const started = performance.now();
  for (let index = 0; index < count; index += 1) {
    handle.observe({
      type: "response.output_audio_transcript.done",
      response_id: "ceiling",
      transcript,
    });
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
    const readback = createReadbackWithTarget({ ...READBACK_FIELDS, purpose });
    const handle = readback.openObservation();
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
    handle.observe({
      type: "response.output_audio_transcript.delta", response_id: "suffix", delta,
    });
    handle.observe(doneEvent(suffix));
    handle.observe(doneEvent(`${revisedPrefix}${suffix}`));
    if (distinctEdit) {
      handle.observe(doneEvent(`${revisedPrefix}!${suffix}`));
    }
    handle.observe({
      type: "response.done",
      response: {
        id: "suffix",
        status: "completed",
        output: distinctEdit ? [{ content: [{ transcript: `${SPOKEN}. ${purpose}.` }] }] : [],
      },
    });
    expect(readback.missingFields()).toEqual(missing);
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
      const handle = createReadbackWithTarget().openObservation();
      const seeded = "x".repeat(2000);
      handle.observe({
        type: "response.output_audio_transcript.delta",
        response_id: "ceiling",
        delta: seeded,
      });
      for (let index = 0; index < 12; index += 1) {
        handle.observe({
          type: "response.output_audio_transcript.done",
          response_id: "ceiling",
          transcript: distinct(index),
        });
      }
    }
    const distinctMany = performance.now() - distinctStarted;
    expect(distinctMany).toBeLessThan(distinctOnce * 3 + 40);

    const transcript = `${SPOKEN}${"x".repeat(1500 - SPOKEN.length)}`;
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe({
      type: "response.output_audio_transcript.delta",
      response_id: "long",
      delta: transcript,
    });
    const sameEdit = `${transcript.slice(0, -1)}y`;
    handle.observe({
      type: "response.output_audio_transcript.done",
      response_id: "long",
      transcript: sameEdit,
    });
    for (let index = 0; index < 11; index += 1) {
      handle.observe({
        type: "response.output_audio_transcript.done",
        response_id: "long",
        transcript: sameEdit,
      });
    }
    handle.observe({
      type: "response.done",
      response: { id: "long", status: "completed" },
    });
    expect(readback.missingFields()).toEqual([]);
  });
});
