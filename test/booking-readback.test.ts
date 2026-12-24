import { describe, expect, it } from "vitest";
import { createBookingReadback } from "../src/calendar/booking-readback.js";
import { assistantResponseEvents, createReadbackWithTarget, READBACK_FIELDS, READBACK_REFERENCE_TIME } from "./helpers.js";

const TEXT = "Ada Lovelace, 555-123-9876, Friday, September eleventh, 10:00 AM to 10:30 AM Eastern Time";
const TEXT_WITHOUT_NAME = TEXT.replace("Ada Lovelace, ", "");
const ALL_FIELDS = ["callerName", "callbackNumber", "date", "startTime", "endTime", "timezone"];

function delta(responseId: unknown, text: unknown): Record<string, unknown> {
  return { type: "response.output_audio_transcript.delta", response_id: responseId, delta: text };
}

function done(responseId: unknown, status: unknown = "completed"): Record<string, unknown> {
  return { type: "response.done", response: { id: responseId, status } };
}

function payload(text: string, id?: unknown): Record<string, unknown> {
  return {
    type: "response.done",
    response: { id, status: "completed", output: [{ content: [{ transcript: text }] }] },
  };
}

describe("Booking confirmation Readback", () => {
  it("completes a response started before the first target was installed", () => {
    const readback = createBookingReadback();
    const handle = readback.openObservation();
    handle.observe(delta("early", TEXT));
    expect(readback.missingFields()).toBeUndefined();

    expect(readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME)).toMatchObject({
      status: "installed",
    });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);

    handle.observe(done("early"));
    expect(readback.missingFields()).toEqual([]);
  });

  it("covers the current proposal only when its streamed response completes", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe({
      type: "response.output_audio_transcript.delta",
      response_id: "response-1",
      delta: "Ada Lovelace, callback +15551239876, Friday, September eleventh 10:00 AM to 10:30 AM Eastern Time.",
    });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    handle.observe({
      type: "response.done",
      response: { id: "response-1", status: "completed" },
    });
    expect(readback.missingFields()).toEqual([]);
  });

  it("keeps interleaved responses separate and preserves an unfinished response", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta("one", "Ada Lovelace, callback +15551239876, "));
    handle.observe(delta("two", "Friday, September eleventh 10:00 AM 10:30 AM Eastern Time"));
    handle.observe(done("two"));
    expect(readback.missingFields()).toEqual(["callerName", "callbackNumber"]);
    handle.observe(delta("one", "Friday, September eleventh 10:00 AM 10:30 AM Eastern Time"));
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual([]);
  });

  it.each([
    ["completed", true], ["cancelled", false], ["failed", false],
    ["incomplete", false], ["unknown", false], [null, false], [42, false],
  ])("discards stream assembly after completion status %s", (status, expected) => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta("one", TEXT));
    handle.observe(done("one", status));
    expect(readback.missingFields()).toEqual(expected ? [] : ALL_FIELDS);

    readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME);
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it.each([undefined, null, 42, "", {}, []])("ignores unusable stream identity %j", (id) => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta(id, TEXT));
    handle.observe({ type: "response.output_audio_transcript.done", response_id: id, transcript: TEXT });
    handle.observe(done(id));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    handle.observe(payload(TEXT, id));
    expect(readback.missingFields()).toEqual([]);
  });

  it("accepts payload-only completion without a response identity", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe({
      type: "response.done",
      response: { status: "completed", output: [{ content: [{ transcript: TEXT }] }] },
    });
    expect(readback.missingFields()).toEqual([]);
  });

  it("ignores malformed and unrelated records and still accepts a later complete response", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    for (const event of [
      {}, { type: 42 }, { type: "conversation.item.input_audio_transcription.completed", transcript: TEXT },
      delta("one", 42), { type: "response.done" }, { type: "response.done", response: null },
      { type: "response.done", response: { status: "completed", output: {} } },
      { type: "response.done", response: { status: "completed", output: [null, 42, {}, { content: [null, {}, { transcript: 42 }] }] } },
    ]) {
      handle.observe(event);
      expect(readback.missingFields()).toEqual(ALL_FIELDS);
    }
    handle.observe(payload(TEXT));
    expect(readback.missingFields()).toEqual([]);
  });

  it("extracts transcript parts from supported payload items while ignoring malformed parts", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe({
      type: "response.done",
      response: {
        status: "completed",
        output: [null, { content: "invalid" }, { content: [null, { transcript: "Ada Lovelace, callback +15551239876, " }] },
          { content: [{ transcript: 42 }, { transcript: "Friday, September eleventh 10:00 AM 10:30 AM Eastern Time." }] }],
      },
    });
    expect(readback.missingFields()).toEqual([]);
  });

  it("uses the target current at completion across clearing and replacement", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta("one", TEXT));
    readback.clearTarget();
    expect(readback.missingFields()).toBeUndefined();
    readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME);
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual([]);

    handle.observe(delta("two", TEXT));
    readback.installTarget({ ...READBACK_FIELDS, callerName: "Grace Hopper" }, READBACK_REFERENCE_TIME);
    handle.observe(done("two"));
    expect(readback.missingFields()).toEqual(["callerName"]);
  });

  it("consumes a stream completed without a target", () => {
    const readback = createBookingReadback();
    const handle = readback.openObservation();
    handle.observe(delta("three", TEXT));
    handle.observe(done("three"));
    expect(readback.missingFields()).toBeUndefined();
    readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME);
    handle.observe(done("three"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it.each([
    { stream: TEXT, payload: `X${TEXT}`, missing: ["callerName"] },
    { stream: `X${TEXT}`, payload: TEXT, missing: ["callerName"] },
    { stream: TEXT_WITHOUT_NAME, payload: TEXT.replace("Eastern Time", ""), missing: ["callerName"] },
    { stream: "Ada Lovelace", payload: TEXT_WITHOUT_NAME, missing: ["callerName"] },
  ])("reports gaps from the best single eligible transcript %j", ({ stream, payload: text, missing }) => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta("one", stream));
    handle.observe(payload(text, "one"));
    expect(readback.missingFields()).toEqual(missing);
  });

  it("preserves partial diagnostics through empty, whitespace-only and cancelled completions", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(payload(TEXT_WITHOUT_NAME));
    expect(readback.missingFields()).toEqual(["callerName"]);

    handle.observe(done("empty"));
    expect(readback.missingFields()).toEqual(["callerName"]);

    handle.observe(payload(" \t\n"));
    expect(readback.missingFields()).toEqual(["callerName"]);

    handle.observe(delta("cancelled", TEXT));
    handle.observe(done("cancelled", "cancelled"));
    expect(readback.missingFields()).toEqual(["callerName"]);
    handle.observe(done("cancelled"));
    expect(readback.missingFields()).toEqual(["callerName"]);
  });

  it("requires all spoken values and purpose only when present", () => {
    const readback = createReadbackWithTarget({ ...READBACK_FIELDS, purpose: "Website review" });
    const handle = readback.openObservation();
    handle.observe(payload(TEXT));
    expect(readback.missingFields()).toEqual(["purpose"]);
    handle.observe(payload(`${TEXT}, Website review`));
    expect(readback.missingFields()).toEqual([]);

    readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME);
    for (const [spoken, field] of [
      ["Ada Lovelace", "callerName"],
      ["555-123-9876", "callbackNumber"],
      ["Friday, September eleventh", "date"],
      ["10:00 AM", "startTime"],
      ["10:30 AM", "endTime"],
      ["Eastern Time", "timezone"],
    ] as const) {
      handle.observe(payload(TEXT.replace(spoken, "wrong")));
      expect(readback.missingFields()).toEqual([field]);
    }
  });

  it("isolates observation handles even when response identities coincide", () => {
    const readback = createReadbackWithTarget();
    const one = readback.openObservation();
    const two = readback.openObservation();
    one.observe(delta("same", TEXT));
    two.observe(done("same"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    one.observe(done("same"));
    expect(readback.missingFields()).toEqual([]);
  });

  it("makes observations inert after idempotent close", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta("one", TEXT));
    handle.close();
    handle.close();
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    for (const event of assistantResponseEvents({ responseId: "two", transcriptDelta: TEXT, payloadTranscript: TEXT })) {
      handle.observe(event);
      expect(readback.missingFields()).toEqual(ALL_FIELDS);
    }
  });

  it("keeps repeated-fragment offsets in UTF-16 after a supplementary code point", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe(delta("one", "😀 0:00 AM Ada Lovelace +15551239876 Friday, September eleventh 10:30 AM Eastern Time 1"));
    handle.observe(delta("one", "0:00 AM"));
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual(["startTime"]);
  });

  it("covers no Readback field once output-audio transcript text would pass 2000 characters", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    const withinLimit = `${TEXT}${"x".repeat(2000 - TEXT.length)}`;
    expect(withinLimit).toHaveLength(2000);
    handle.observe(delta("exact", withinLimit));
    handle.observe(done("exact"));
    expect(readback.missingFields()).toEqual([]);

    readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME);
    handle.observe(payload(TEXT_WITHOUT_NAME));
    expect(readback.missingFields()).toEqual(["callerName"]);
    handle.observe(delta("over", `${withinLimit}!`));
    handle.observe(done("over"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);

    const huge = `${TEXT}${"m".repeat(4000)}`;
    handle.observe({
      type: "response.output_audio_transcript.done",
      response_id: "done-over",
      delta: huge,
      transcript: huge,
    });
    handle.observe(done("done-over"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);

    handle.observe(delta("grown", withinLimit));
    handle.observe(delta("grown", "!"));
    handle.observe(delta("grown", TEXT));
    handle.observe(done("grown"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    handle.observe(delta("other", TEXT));
    handle.observe(done("other"));
    expect(readback.missingFields()).toEqual([]);
  });

  it("keeps an equal done transcript of a long Readback without retaining the extra copy", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    const transcript = `${TEXT}${"x".repeat(1500 - TEXT.length)}`;
    expect(transcript).toHaveLength(1500);
    handle.observe(delta("long", transcript));
    handle.observe({
      type: "response.output_audio_transcript.done",
      response_id: "long",
      transcript,
    });
    handle.observe(done("long"));
    expect(readback.missingFields()).toEqual([]);
  });

  it("covers no Readback field when completed response transcript text would pass 2000 characters", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    const withinLimit = `${TEXT}${"x".repeat(2000 - TEXT.length)}`;
    handle.observe(payload(withinLimit, "payload-fit"));
    expect(readback.missingFields()).toEqual([]);

    readback.installTarget(READBACK_FIELDS, READBACK_REFERENCE_TIME);
    handle.observe(payload(TEXT_WITHOUT_NAME));
    expect(readback.missingFields()).toEqual(["callerName"]);
    handle.observe(payload(`${withinLimit}!`, "payload-over"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    handle.observe(delta("stream-over", "y".repeat(2001)));
    handle.observe(payload(TEXT, "stream-over"));
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
    handle.observe({
      type: "response.done",
      response: {
        id: "parts-over",
        status: "completed",
        output: [{ content: [{ transcript: TEXT }, { transcript: "z".repeat(2000) }] }],
      },
    });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("allows a repeated supplementary code point to finish a returned field", () => {
    const readback = createReadbackWithTarget({ ...READBACK_FIELDS, callerName: "Ada😀" });
    const handle = readback.openObservation();
    handle.observe(delta("one", "😀 +15551239876 Friday, September eleventh 10:00 AM 10:30 AM Eastern Time Ada"));
    handle.observe(delta("one", "😀"));
    handle.observe(done("one"));
    expect(readback.missingFields()).toEqual([]);
  });
});
