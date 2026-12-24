import { describe, expect, it } from "vitest";
import { assistantItemId, assistantResponseEvents, createReadbackWithTarget } from "./helpers.js";

const TEXT = "Ada Lovelace, 555-123-9876, Friday, September eleventh, 10:00 AM to 10:30 AM Eastern Time";
const ALL_FIELDS = ["callerName", "callbackNumber", "date", "startTime", "endTime", "timezone"];
const RESPONSE_ID = "resp-readback";
const ITEM_ID = "item-readback";

function finishReadback(
  handle: { observe(event: Readonly<Record<string, unknown>>): void },
  responseId = RESPONSE_ID,
  itemId = ITEM_ID,
): void {
  handle.observe({
    type: "response.output_audio_transcript.delta",
    response_id: responseId,
    item_id: itemId,
    delta: TEXT,
  });
  handle.observe({
    type: "response.done",
    response: { id: responseId, status: "completed" },
  });
}

describe("Readback cutoff", () => {
  it.each([
    { type: "output_audio_buffer.cleared", response_id: RESPONSE_ID },
    { type: "conversation.item.truncated", item_id: ITEM_ID },
  ])("keeps a prior $type local to its handle when ids coincide", (cutoff) => {
    const readback = createReadbackWithTarget();
    const interrupted = readback.openObservation();
    const other = readback.openObservation();
    interrupted.observe(cutoff);
    finishReadback(interrupted);
    expect(readback.missingFields()).toEqual(ALL_FIELDS);

    finishReadback(other);
    expect(readback.missingFields()).toEqual([]);
    other.close();
    other.observe(cutoff);
    interrupted.observe(cutoff);
    expect(readback.missingFields()).toEqual([]);
  });

  it.each([
    { stream: TEXT, payload: TEXT, earning: "stream" },
    { stream: TEXT, payload: `Confirmed. ${TEXT}`, earning: "stream" },
    { stream: TEXT, payload: "Ada Lovelace", earning: "stream", partial: "payload" },
    { stream: "Ada Lovelace", payload: TEXT, earning: "payload", partial: "stream" },
  ] as const)("withdraws for the complete $earning item (#%#)", ({ stream, payload, earning, partial }) => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    const events = assistantResponseEvents({
      responseId: RESPONSE_ID, transcriptDelta: stream, payloadTranscript: payload,
    });
    for (const event of events) handle.observe(event);
    expect(readback.missingFields()).toEqual([]);
    if (partial) {
      handle.observe({ type: "conversation.item.truncated", item_id: assistantItemId(RESPONSE_ID, partial) });
      expect(readback.missingFields()).toEqual([]);
    }
    handle.observe({ type: "conversation.item.truncated", item_id: assistantItemId(RESPONSE_ID, earning) });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("withdraws a finished Readback when the earning response's audio is cleared", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    finishReadback(handle);
    expect(readback.missingFields()).toEqual([]);

    handle.observe({
      type: "output_audio_buffer.cleared",
      response_id: RESPONSE_ID,
    });

    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("withdraws a finished Readback when the earning item is truncated", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    finishReadback(handle);
    expect(readback.missingFields()).toEqual([]);

    handle.observe({
      type: "conversation.item.truncated",
      item_id: ITEM_ID,
      content_index: 0,
      audio_end_ms: 800,
    });

    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("withdraws when the cutoff names the payload item that earned the Readback", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe({
      type: "response.done",
      response: {
        id: "resp-payload",
        status: "completed",
        output: [{ id: "item-payload", type: "message", content: [{ transcript: TEXT }] }],
      },
    });
    expect(readback.missingFields()).toEqual([]);

    handle.observe({
      type: "conversation.item.truncated",
      item_id: "item-payload",
      content_index: 0,
      audio_end_ms: 400,
    });

    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("withdraws when the payload item that also earned the Readback is cut off", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    handle.observe({
      type: "response.output_audio_transcript.delta",
      response_id: RESPONSE_ID,
      item_id: "item-stream",
      delta: TEXT,
    });
    handle.observe({
      type: "response.done",
      response: {
        id: RESPONSE_ID,
        status: "completed",
        output: [{ id: "item-payload", content: [{ transcript: TEXT }] }],
      },
    });
    expect(readback.missingFields()).toEqual([]);

    handle.observe({ type: "conversation.item.truncated", item_id: "item-payload", audio_end_ms: 900 });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("does not finish a Readback whose earning item was already cut off", () => {
    const cleared = createReadbackWithTarget();
    const clearedHandle = cleared.openObservation();
    clearedHandle.observe({ type: "output_audio_buffer.cleared", response_id: RESPONSE_ID });
    finishReadback(clearedHandle);
    expect(cleared.missingFields()).toEqual(ALL_FIELDS);

    const truncated = createReadbackWithTarget();
    const truncatedHandle = truncated.openObservation();
    truncatedHandle.observe({
      type: "conversation.item.truncated",
      item_id: ITEM_ID,
      content_index: 0,
      audio_end_ms: 250,
    });
    finishReadback(truncatedHandle);
    expect(truncated.missingFields()).toEqual(ALL_FIELDS);
  });

  it("leaves the Readback finished when caller speech starts and the earning item is not cut off", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    finishReadback(handle);

    handle.observe({ type: "input_audio_buffer.speech_started", item_id: ITEM_ID });
    handle.observe({ type: "output_audio_buffer.stopped", response_id: RESPONSE_ID });
    handle.observe({ type: "output_audio_buffer.cleared", response_id: "resp-other" });
    handle.observe({ type: "conversation.item.truncated", item_id: "item-other", audio_end_ms: 100 });
    handle.observe({ type: "output_audio_buffer.cleared" });
    handle.observe({ type: "conversation.item.truncated", audio_end_ms: 100 });

    expect(readback.missingFields()).toEqual([]);
  });

  it("leaves the Readback finished when a later response is cancelled or does not cover it", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    finishReadback(handle);

    handle.observe({
      type: "response.output_audio_transcript.delta",
      response_id: "resp-later",
      item_id: "item-later",
      delta: TEXT,
    });
    handle.observe({
      type: "response.done",
      response: { id: "resp-later", status: "cancelled" },
    });
    expect(readback.missingFields()).toEqual([]);

    handle.observe({
      type: "response.output_audio_transcript.delta",
      response_id: "resp-partial",
      item_id: "item-partial",
      delta: "Ada Lovelace",
    });
    handle.observe({
      type: "response.done",
      response: { id: "resp-partial", status: "completed" },
    });
    handle.observe({ type: "conversation.item.truncated", item_id: "item-partial", audio_end_ms: 200 });
    handle.observe({ type: "output_audio_buffer.cleared", response_id: "resp-later" });

    expect(readback.missingFields()).toEqual([]);

    handle.observe({ type: "conversation.item.truncated", item_id: ITEM_ID, audio_end_ms: 800 });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });

  it("accepts a fresh complete Readback after the earning item was cut off", () => {
    const readback = createReadbackWithTarget();
    const handle = readback.openObservation();
    finishReadback(handle);
    handle.observe({ type: "conversation.item.truncated", item_id: ITEM_ID, audio_end_ms: 800 });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);

    finishReadback(handle, "resp-fresh", "item-fresh");
    expect(readback.missingFields()).toEqual([]);

    handle.observe({ type: "conversation.item.truncated", item_id: ITEM_ID, audio_end_ms: 800 });
    handle.observe({ type: "output_audio_buffer.cleared", response_id: RESPONSE_ID });
    expect(readback.missingFields()).toEqual([]);

    handle.observe({ type: "output_audio_buffer.cleared", response_id: "resp-fresh" });
    expect(readback.missingFields()).toEqual(ALL_FIELDS);
  });
});
