import { describe, expect, it } from "vitest";
import { createAppointmentProposals } from "../src/calendar/booking-proposal.js";
import { assistantResponseEvents } from "./helpers.js";

const REFERENCE_TIME = new Date("2026-12-01T18:37:00Z");
const ARGS = {
  callerName: "Jordan Smith",
  callbackNumber: "+15551234567",
  callbackConfirmed: true,
  date: "2026-12-04",
  startTime: "14:00",
};
const READBACK = "Jordan Smith, callback number 555-123-4567, Friday, December fourth, two PM to two thirty PM Eastern Time";
const CAPTURED = [
  "I have a proposal for Jordan Smith, callback number plus one, five five five, one two three, four five six seven, on December fourth, twenty twenty-six, starting at two PM and ending at two thirty PM, Eastern Time. Would you like me to confirm this appointment?",
  "Here's the proposed appointment. Name: Jordan Smith. Callback number: plus one, five five five, one two three, four five six seven. Date: December fourth, twenty twenty-six. Start time: two o'clock PM. End time: two thirty PM. Timezone: America/New_York. No purpose was included in this proposal.",
  "I have a proposed appointment for Jordan Smith, callback number plus one, five five five, one two three, four five six seven, on December fourth, twenty twenty-six, from two o'clock PM to two thirty PM Eastern Time.",
];

function startProposal(overrides: Partial<typeof ARGS> & { purpose?: string } = {}, referenceTime = REFERENCE_TIME) {
  const proposals = createAppointmentProposals({ callId: "spoken-readback", now: () => referenceTime });
  const proposal = proposals.propose({ ...ARGS, ...overrides });
  if (proposal.status !== "proposed") throw new Error(proposal.message);
  const readback = proposals.openReadback();
  return {
    proposal,
    confirm(transcript: string, payloadTranscript?: string) {
      for (const event of assistantResponseEvents({ responseId: "spoken", transcriptDelta: transcript, payloadTranscript })) {
        readback.observe(event);
      }
      return proposals.checkConfirmation({ confirmed: true, proposalId: proposal.proposalId });
    },
  };
}

describe("spoken Readback", () => {
  it("returns the spoken sentence and structured appointment fields", () => {
    const { proposal, confirm } = startProposal();
    expect(proposal.readback).toBe(READBACK);
    expect(proposal.fields).toEqual({
      callerName: "Jordan Smith", callbackNumber: "+15551234567", date: "2026-12-04",
      startTime: "14:00", endTime: "14:30", timezone: "America/New_York",
    });
    expect(confirm(proposal.readback).status).toBe("eligible");
  });

  it.each(CAPTURED.map((transcript, index) => ({ transcript, fixture: index + 1 })))(
    "checks weekday and spoken timezone in Grok Voice 3.0 fixture $fixture", ({ transcript, fixture }) => {
      const { confirm } = startProposal();
      expect(confirm(transcript)).toMatchObject({
        status: "readback_incomplete", missingFields: fixture === 2 ? ["date", "timezone"] : ["date"],
      });
      const withWeekday = transcript.replace("December fourth", "Friday, December fourth");
      if (fixture === 2) {
        expect(confirm(withWeekday)).toMatchObject({ status: "readback_incomplete", missingFields: ["timezone"] });
      }
      expect(confirm(withWeekday.replace("America/New_York", "Eastern Time")).status).toBe("eligible");
    },
  );

  it.each([
    ["555-123-4567", "555-123-4568", "callbackNumber"],
    ["555-123-4567", "+44 555-123-4567", "callbackNumber"],
    ["555-123-4567", "555-123-4567 eight", "callbackNumber"],
    ["December fourth", "December fifth", "date"],
    ["December fourth", "December fourth, 2027", "date"],
    ["December fourth", "December fourth, two thousand twenty-seven", "date"],
    ["December fourth", "December fourth of twenty twenty-seven", "date"],
    ["Friday", "Thursday", "date"],
    ["two PM", "three PM", "startTime"],
    ["two PM", "1:02 PM", "startTime"],
    ["two PM", "12:02 PM", "startTime"],
    ["two PM", "twenty-two PM", "startTime"],
    ["two thirty PM", "three PM", "endTime"],
    ["two PM", "two AM", "startTime"],
    ["two PM", "two", "startTime"],
    ["Eastern Time", "", "timezone"],
    ["Eastern Time", "America/New_York", "timezone"],
    ["Eastern Time", "Eastern European Time", "timezone"],
    ["Jordan Smith", "Jordan", "callerName"],
  ])("reports only the missing field for %s spoken as %s", (original, changed, field) => {
    expect(startProposal().confirm(READBACK.replace(original, changed))).toMatchObject({
      status: "readback_incomplete", missingFields: [field],
    });
  });

  it("preserves the required year across midnight UTC while it is still December in Eastern Time", () => {
    const { proposal, confirm } = startProposal({ date: "2027-01-04" }, new Date("2027-01-01T01:00:00Z"));
    const withoutYear = "Jordan Smith, callback number 555-123-4567, Monday, January fourth, two PM to two thirty PM Eastern Time";
    expect(proposal.readback).toBe(withoutYear.replace("fourth", "fourth, twenty twenty-seven"));
    expect(confirm(withoutYear)).toMatchObject({ status: "readback_incomplete", missingFields: ["date"] });
    expect(confirm(proposal.readback.replace("twenty twenty-seven", "two thousand twenty-seven")).status).toBe("eligible");
  });

  it("does not count the beginning of a different spoken day", () => {
    const { confirm } = startProposal({ date: "2026-12-30" }, new Date("2026-12-24T18:00:00Z"));
    expect(confirm("Jordan Smith, 555-123-4567, Wednesday, December thirty-first, two PM to two thirty PM Eastern Time")).toMatchObject({
      status: "readback_incomplete", missingFields: ["date"],
    });
  });

  it("does not confirm the 30th from a spoken 31st followed by the real times", () => {
    const { confirm } = startProposal({ date: "2026-12-30" }, new Date("2026-12-24T18:00:00Z"));
    const spoken = "Jordan Smith, callback number 555-123-4567, Wednesday, December thirty-one PM, two PM to two thirty PM Eastern Time";
    expect(confirm(spoken)).toMatchObject({ status: "readback_incomplete", missingFields: ["date"] });
    expect(confirm(spoken.replace("thirty-one", "thirty one"))).toMatchObject({
      status: "readback_incomplete", missingFields: ["date"],
    });
  });

  it("does not confirm the 20th from a spoken 21st followed by the real times", () => {
    const { confirm } = startProposal({ date: "2027-01-20" }, new Date("2027-01-10T15:00:00Z"));
    expect(confirm("Jordan Smith, callback number 555-123-4567, Wednesday, January twenty-one PM, two PM to two thirty PM Eastern Time")).toMatchObject({
      status: "readback_incomplete", missingFields: ["date"],
    });
  });

  it("still confirms the 30th when the day is thirty and the time is separate", () => {
    const { proposal, confirm } = startProposal({ date: "2026-12-30" }, new Date("2026-12-24T18:00:00Z"));
    expect(confirm(proposal.readback).status).toBe("eligible");
    expect(confirm(proposal.readback.replace("thirtieth", "thirty")).status).toBe("eligible");
  });

  it.each([
    "Friday, December fourth, year 2027, two PM to two thirty PM Eastern Time",
    "Friday, December fourth, the year 2027, two PM to two thirty PM Eastern Time",
    "Friday, December fourth in the year 2027, two PM to two thirty PM Eastern Time",
    "Friday, December fourth and twenty twenty-seven, two PM to two thirty PM Eastern Time",
  ])("does not confirm a current-year date spoken as %s", (transcript) => {
    const { confirm } = startProposal();
    expect(confirm(`Jordan Smith, callback number 555-123-4567, ${transcript}`)).toMatchObject({
      status: "readback_incomplete", missingFields: ["date"],
    });
  });

  it.each(["two thirty PM to two PM", "two thirty P.M. to two P.M."])("rejects the reversed range %s", (range) => {
    const reversed = READBACK.replace("two PM to two thirty PM", range);
    expect(startProposal().confirm(reversed)).toMatchObject({
      status: "readback_incomplete", missingFields: ["startTime", "endTime"],
    });
  });

  it("accepts a day-first date and a phone sentence followed by a time", () => {
    expect(startProposal().confirm(READBACK.replace("Friday, December fourth", "Friday the fourth of December")).status).toBe("eligible");
    expect(startProposal().confirm("Jordan Smith. Callback 555-123-4567. 2 PM to 2:30 PM Eastern Time. Friday, December fourth.").status).toBe("eligible");
  });

  it("keeps a digit-like surname separate from the callback in the verbatim Readback", () => {
    const { proposal, confirm } = startProposal({ callerName: "Jordan Oh" });
    expect(confirm(proposal.readback).status).toBe("eligible");
  });

  it("accepts names with apostrophes omitted in the transcript", () => {
    const { proposal, confirm } = startProposal({ callerName: "Jordan O'Neil" });
    expect(confirm(proposal.readback.replace("O'Neil", "ONeil")).status).toBe("eligible");
  });

  it("accepts mixed digits and number words, clock punctuation, and text punctuation", () => {
    const { confirm } = startProposal({ callerName: "Jordan Smith", callbackNumber: "+15550234567", purpose: "Website review" });
    expect(confirm("JORDAN, smith, (555) oh 2 3-4567, Friday December 4, 2 o’clock P.M. to 2:30 p m Eastern. Website, review!").status).toBe("eligible");
  });

  it("requires the country code of an international callback number", () => {
    const { proposal, confirm } = startProposal({ callbackNumber: "+442079460958" });
    expect(proposal.readback).toContain("plus four four two zero seven nine four six zero nine five eight");
    expect(confirm(proposal.readback.replace(/plus four four /, ""))).toMatchObject({
      status: "readback_incomplete", missingFields: ["callbackNumber"],
    });
    expect(confirm(proposal.readback.replace(/plus four four[^,]+/, "+44 20 7946 0958")).status).toBe("eligible");
  });

  it("keeps incomplete diagnostics from one witness and accepts a fresh complete Readback", () => {
    const { confirm } = startProposal({ purpose: "Website review" });
    expect(confirm(READBACK, "Website review in Eastern Time")).toMatchObject({
      status: "readback_incomplete", missingFields: ["purpose"],
    });
    expect(confirm(`${READBACK}. Review website.`)).toMatchObject({
      status: "readback_incomplete", missingFields: ["purpose"],
    });
    expect(confirm(`${READBACK}. Website review.`).status).toBe("eligible");
  });
});
