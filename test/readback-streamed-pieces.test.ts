import { describe, expect, it } from "vitest";
import { createBookingReadback, type ReadbackFields } from "../src/calendar/booking-readback.js";
import { READBACK_REFERENCE_TIME } from "./helpers.js";

// The end time repeats the words of the start time, as it does in nearly every booking.
const FIELDS: ReadbackFields = {
  callerName: "Jordan Smith",
  callbackNumber: "+15551234567",
  date: "2026-12-04",
  startTime: "14:00",
  endTime: "14:30",
  timezone: "America/New_York",
};
const RESPONSE_ID = "resp-pieces";

type Final = "none" | "done transcript" | "completed payload";

function characters(size: number) {
  return (text: string): string[] => text.match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? [];
}

const SPLITS: ReadonlyArray<readonly [string, (text: string) => string[]]> = [
  ["words with leading spaces", (text) => text.match(/\s*\S+/g) ?? []],
  ["words with trailing spaces", (text) => text.match(/\S+\s*/g) ?? []],
  ["words and spaces apart", (text) => text.match(/\s+|\S+/g) ?? []],
  ["single characters", characters(1)],
];

function missingAfter(
  pieces: readonly string[],
  options: { fields?: ReadbackFields; final?: Final; finalText?: string } = {},
): readonly string[] | undefined {
  const { fields = FIELDS, final = "none", finalText = pieces.join("") } = options;
  const readback = createBookingReadback();
  expect(readback.installTarget(fields, READBACK_REFERENCE_TIME).status).toBe("installed");
  const handle = readback.openObservation();
  for (const delta of pieces) {
    handle.observe({ type: "response.output_audio_transcript.delta", response_id: RESPONSE_ID, delta });
  }
  handle.observe({
    type: "response.output_audio_transcript.done",
    response_id: RESPONSE_ID,
    ...(final === "done transcript" ? { transcript: finalText } : {}),
  });
  handle.observe({
    type: "response.done",
    response: {
      id: RESPONSE_ID,
      status: "completed",
      ...(final === "completed payload" ? { output: [{ content: [{ transcript: finalText }] }] } : {}),
    },
  });
  return readback.missingFields();
}

function sentenceFor(fields: ReadbackFields): string {
  const installed = createBookingReadback().installTarget(fields, READBACK_REFERENCE_TIME);
  if (installed.status !== "installed") throw new Error(installed.message);
  return installed.sentence;
}

describe("Readback streamed in small pieces", () => {
  describe.each(SPLITS)("%s", (_name, split) => {
    it.each<Final>(["none", "done transcript", "completed payload"])(
      "finishes a correct readback with final transcript: %s",
      (final) => {
        expect(missingAfter(split(sentenceFor(FIELDS)), { final })).toEqual([]);
      },
    );

    it.each([
      ["callerName", { callerName: "Jordan Smythe" }],
      ["callbackNumber", { callbackNumber: "+15551234557" }],
      ["date", { date: "2026-12-11" }],
      ["startTime", { startTime: "13:30" }],
      ["endTime", { endTime: "15:00" }],
    ] as const)("still refuses a readback that states the wrong %s", (field, wrong) => {
      const spoken = sentenceFor({ ...FIELDS, ...wrong });
      for (const final of ["none", "done transcript", "completed payload"] as const) {
        expect(missingAfter(split(spoken), { final })).toEqual([field]);
      }
    });
  });

  it.each([
    ["on the hour", { startTime: "09:00", endTime: "09:30" }],
    ["across the hour", { startTime: "15:30", endTime: "16:00" }],
    ["across noon", { startTime: "11:30", endTime: "12:00" }],
    ["for a surname that contains the first name", { callerName: "John Johnson" }],
    ["with a repeated date word", { date: "2026-12-02", startTime: "14:00", endTime: "14:30" }],
  ] as const)("finishes a word-by-word readback %s", (_name, changes) => {
    const fields = { ...FIELDS, ...changes };
    expect(missingAfter(sentenceFor(fields).match(/\s*\S+/g) ?? [], { fields })).toEqual([]);
  });

  // The provider may have sent an earlier phrase again, so a repeated phrase
  // proves nothing by itself. A final transcript of the same speech settles it.
  describe("with a repeated phrase", () => {
    const pieces = [
      "Is it 12:00 PM, or ",
      "2:00 PM",
      " to 2:30 PM Eastern Time? Jordan Smith, 555-123-4567, Friday, December fourth.",
    ];

    it("does not count a field stated only by the repeated phrase", () => {
      expect(missingAfter(pieces)).toEqual(["startTime"]);
    });

    it.each<Final>(["done transcript", "completed payload"])("counts it when a %s states the same speech", (final) => {
      expect(missingAfter(pieces, { final })).toEqual([]);
      expect(missingAfter(pieces, { final, finalText: ` ${pieces.join("")}\n` })).toEqual([]);
    });

    it.each<Final>(["done transcript", "completed payload"])("does not count it when a %s states only the phrase", (final) => {
      expect(missingAfter(pieces, { final, finalText: "2:00 PM" })).toEqual(["startTime"]);
    });
  });
});
