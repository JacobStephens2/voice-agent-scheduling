import { describe, expect, it } from "vitest";
import { createBookingReadback, type ReadbackFields } from "../src/calendar/booking-readback.js";
import { READBACK_REFERENCE_TIME } from "./helpers.js";

const FIELDS: ReadbackFields = {
  callerName: "Jordan Smith",
  callbackNumber: "+15551234567",
  date: "2026-12-04",
  startTime: "14:00",
  endTime: "14:30",
  timezone: "America/New_York",
};
const READBACK =
  "Jordan Smith, callback number 555-123-4567, Friday, December fourth, two PM to two thirty PM Eastern Time";
const TIMES = ["startTime", "endTime"];

interface Speech {
  readonly fields?: Partial<ReadbackFields>;
  readonly deltas?: readonly string[];
  readonly payload?: string;
}

function missingAfter(speech: string | Speech): readonly string[] | undefined {
  const { fields = {}, deltas = [], payload } = typeof speech === "string" ? { payload: speech } : speech;
  const readback = createBookingReadback();
  expect(readback.installTarget({ ...FIELDS, ...fields }, READBACK_REFERENCE_TIME).status).toBe("installed");
  const handle = readback.openObservation();
  for (const delta of deltas) {
    handle.observe({ type: "response.output_audio_transcript.delta", response_id: "speech", delta });
  }
  handle.observe({
    type: "response.done",
    response: {
      id: "speech",
      status: "completed",
      ...(payload === undefined ? {} : { output: [{ content: [{ transcript: payload }] }] }),
    },
  });
  return readback.missingFields();
}

describe("Readback corrected in the same response", () => {
  it.each([
    ["Actually, it's twelve PM.", TIMES],
    ["Actually, it's at noon.", TIMES],
    ["Sorry, three o'clock.", TIMES],
    ["Sorry, 15:00.", TIMES],
    ["Actually, two AM.", TIMES],
    ["Actually, make that two thirty PM.", TIMES],
    ["Correction, three PM to three thirty PM Eastern Time.", TIMES],
    ["Correction, two thirty PM to three PM.", TIMES],
    ["Correction, one thirty PM to two PM.", TIMES],
    ["Correction, starting at one thirty PM and ending at two PM.", TIMES],
    ["Let's make it three PM instead of two PM.", TIMES],
    ["Sorry, I meant Saturday, December fifth.", ["date"]],
    ["Sorry, December fifth.", ["date"]],
    ["Sorry, the fifth of December.", ["date"]],
    ["Actually, Monday.", ["date"]],
    ["That's December fourth, twenty twenty-seven.", ["date"]],
    ["That's Saturday, December fifth, not Friday, December fourth.", ["date"]],
    ["Sorry, the number is 555-123-4568.", ["callbackNumber"]],
    ["Sorry, five five five, one two three, four five six eight.", ["callbackNumber"]],
    ["That's Pacific Time.", ["timezone"]],
    ["That's two PM Pacific.", ["timezone"]],
    ["Sorry, Monday, December seventh at three PM.", ["date", ...TIMES]],
  ])("does not finish when the agent adds: %s", (correction, missing) => {
    const spoken = `${READBACK}. ${correction}`;
    expect(missingAfter(spoken)).toEqual(missing);
    expect(missingAfter({ deltas: spoken.match(/\s*\S+/g) ?? [] })).toEqual(missing);
  });

  it.each([
    "Would you like me to confirm this appointment?",
    "May I confirm it? It will take one second.",
    "So that's Friday at two PM. Is that right?",
    "That's two PM until two thirty PM on December fourth.",
    "It ends at two thirty PM.",
    "The end time is 2:30 PM, and it starts at 2:00 PM.",
    "Jacob will call 555-123-4567 on Friday, December 4, 2026 at 2 o'clock.",
    "It's a 30-minute call in Eastern Standard Time.",
    `Sorry, I said three PM. Let me repeat that. ${READBACK}.`,
  ])("still finishes when the agent adds: %s", (addition) => {
    expect(missingAfter(`${READBACK}. ${addition}`)).toEqual([]);
  });

  it.each([
    "Three PM on Thursday, December third is taken, so here is the next one.",
    "You asked about noon Pacific Time. Your other number was 555-999-8888.",
    "Not two PM on Monday, then.",
  ])("ignores other details mentioned before the readback: %s", (opening) => {
    expect(missingAfter(`${opening} ${READBACK}.`)).toEqual([]);
  });

  it.each([
    { purpose: "Move the three PM call on Monday" },
    { purpose: "Confirm two thirty PM pickup" },
    { purpose: "Call 555-999-8888 about Pacific Time" },
    { callerName: "April Monday" },
  ])("does not read a correction into the caller's own words %j", (fields) => {
    const spoken = READBACK.replace("Jordan Smith", fields.callerName ?? "Jordan Smith");
    const purpose = fields.purpose ? ` Purpose: ${fields.purpose}.` : ` Thank you, ${fields.callerName}.`;
    expect(missingAfter({ fields, payload: `${spoken}.${purpose} Shall I confirm?` })).toEqual([]);
  });

  it("still hears a correction after a purpose that names the start time", () => {
    const fields = { purpose: "call at two PM" };
    const spoken = `${READBACK}. Purpose: ${fields.purpose}.`;
    expect(missingAfter({ fields, payload: spoken })).toEqual([]);
    expect(missingAfter({ fields, payload: `${spoken} No, two thirty PM.` })).toEqual(TIMES);
  });

  it("does not finish from one transcript copy when the other holds the correction", () => {
    const corrected = `${READBACK}. Actually, it's twelve PM.`;
    expect(missingAfter({ deltas: [corrected], payload: `${READBACK}!` })).toEqual(TIMES);
    expect(missingAfter({ deltas: [`${READBACK}!`], payload: corrected })).toEqual(TIMES);
    expect(missingAfter({ deltas: [corrected], payload: READBACK })).toEqual(TIMES);
  });
});
