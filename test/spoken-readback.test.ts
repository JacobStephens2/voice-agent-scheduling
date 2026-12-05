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
const READBACK = "Jordan Smith, 555-123-4567, Friday, December fourth, two PM to two thirty PM Eastern Time";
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
    ["Friday", "Thursday", "date"],
    ["two PM", "three PM", "startTime"],
    ["two thirty PM", "three PM", "endTime"],
    ["two PM", "two AM", "startTime"],
    ["two PM", "two", "startTime"],
    ["Eastern Time", "", "timezone"],
    ["Eastern Time", "America/New_York", "timezone"],
    ["Jordan Smith", "Jordan", "callerName"],
  ])("reports only the missing field for %s spoken as %s", (original, changed, field) => {
    expect(startProposal().confirm(READBACK.replace(original, changed))).toMatchObject({
      status: "readback_incomplete", missingFields: [field],
    });
  });

  it("preserves the required year across midnight UTC while it is still December in Eastern Time", () => {
    const { proposal, confirm } = startProposal({ date: "2027-01-04" }, new Date("2027-01-01T01:00:00Z"));
    const withoutYear = "Jordan Smith, 555-123-4567, Monday, January fourth, two PM to two thirty PM Eastern Time";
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
