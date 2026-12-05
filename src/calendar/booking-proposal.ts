import { randomBytes } from "node:crypto";
import { extractE164, isE164 } from "../phone.js";
import { createBookingReadback, type ReadbackHandle } from "./booking-readback.js";
import { prepareBookingDay, SCHEDULING_TIMEZONE } from "./policy.js";
import { prepareSpokenReadback, type ReadbackField } from "./spoken-readback.js";

export interface AppointmentProposal {
  readonly proposalId: string;
  readonly callId: string;
  readonly callerName: string;
  readonly callbackNumber: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly timezone: typeof SCHEDULING_TIMEZONE;
  readonly purpose?: string;
}

export type ProposeResult =
  | {
      readonly status: "proposed";
      readonly proposalId: string;
      readonly readback: string;
      readonly fields: Omit<AppointmentProposal, "proposalId" | "callId">;
      readonly message: string;
    }
  | { readonly status: "invalid"; readonly message: string };

export interface IncompleteReadback {
  readonly status: "readback_incomplete";
  readonly missingFields: readonly ReadbackField[];
  readonly message: string;
}

export type ConfirmationEligibility =
  | { readonly status: "eligible"; readonly proposal: AppointmentProposal }
  | IncompleteReadback;

export interface AppointmentProposals {
  propose(args: Record<string, unknown>): ProposeResult;
  openReadback(): ReadbackHandle;
  checkConfirmation(args: Record<string, unknown>): ConfirmationEligibility;
  currentForInsert(captured: AppointmentProposal): AppointmentProposal | undefined;
  discard(captured: AppointmentProposal): void;
  clear(): void;
}

/** Owns one call's transient proposal and Booking confirmation eligibility. */
export function createAppointmentProposals(options: {
  readonly callId: string;
  readonly referenceTime?: Date;
  readonly now: () => Date;
}): AppointmentProposals {
  let current: {
    proposal: AppointmentProposal;
    fields: ReturnType<typeof prepareSpokenReadback>["fields"];
    missingFields: readonly ReadbackField[];
  } | undefined;
  return {
    propose(args) {
      const referenceTime = options.referenceTime ?? options.now();
      const validated = validateProposal(args, options.callId, referenceTime);
      if ("status" in validated) {
        return validated;
      }
      const { sentence, fields } = prepareSpokenReadback(validated, referenceTime);
      current = { proposal: validated, fields, missingFields: fields.map(({ field }) => field) };
      const { proposalId, callId: _callId, ...proposalFields } = validated;
      return {
        status: "proposed",
        proposalId,
        readback: sentence,
        fields: proposalFields,
        message: "Say the readback word for word. Wait for explicit agreement before confirming.",
      };
    },
    openReadback() {
      const readback = createBookingReadback();
      return {
        observe(event) {
          const missingFields = readback.observe(event, current?.fields);
          if (current?.missingFields.length && missingFields) {
            current.missingFields = missingFields;
          }
        },
        close() {
          readback.close();
        },
      };
    },
    checkConfirmation(args) {
      if (!current) {
        return {
          status: "readback_incomplete",
          missingFields: [],
          message: "There is no current appointment proposal on this call to confirm.",
        };
      }
      if (args.confirmed !== true) {
        return {
          status: "readback_incomplete",
          missingFields: [...current.missingFields],
          message:
            "Do not create the appointment. Unclear assent, background speech, or a refusal is not confirmation.",
        };
      }
      if (typeof args.proposalId !== "string" || args.proposalId !== current.proposal.proposalId) {
        return {
          status: "readback_incomplete",
          missingFields: [...current.missingFields],
          message:
            "That confirmation does not match the current proposal on this call. Finish a fresh complete readback first.",
        };
      }
      if (current.missingFields.length > 0) {
        return {
          status: "readback_incomplete",
          missingFields: [...current.missingFields],
          message:
            "The readback is not finished. Complete the full readback without interruption before confirming. Do not create the appointment.",
        };
      }
      return { status: "eligible", proposal: { ...current.proposal } };
    },
    currentForInsert(captured) {
      if (
        captured.callId !== options.callId ||
        current?.proposal.proposalId !== captured.proposalId ||
        current.missingFields.length > 0
      ) {
        return undefined;
      }
      return { ...current.proposal };
    },
    discard(captured) {
      if (captured.callId === options.callId && current?.proposal.proposalId === captured.proposalId) {
        current = undefined;
      }
    },
    clear() {
      current = undefined;
    },
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function invalid(message: string): Extract<ProposeResult, { status: "invalid" }> {
  return { status: "invalid", message };
}

function validateProposal(
  args: Record<string, unknown>,
  callId: string,
  referenceTime: Date,
): AppointmentProposal | Extract<ProposeResult, { status: "invalid" }> {
  const callerName = asString(args.callerName);
  if (!callerName) {
    return invalid("Please ask the caller for their name before proposing an appointment.");
  }
  if (args.callbackConfirmed !== true) {
    return invalid(
      "Ask the caller to confirm the callback number aloud before proposing the appointment.",
    );
  }
  const rawNumber = asString(args.callbackNumber);
  const callbackNumber = rawNumber ? extractE164(rawNumber) : "";
  if (!isE164(callbackNumber)) {
    return invalid(
      "I could not understand that callback number. Ask the caller to repeat it, including the area code.",
    );
  }
  const date = asString(args.date);
  const startTime = asString(args.startTime);
  if (!date || !startTime) {
    return invalid("Please include the chosen date and Eastern start time.");
  }
  const day = prepareBookingDay(date, referenceTime);
  const slot = day.window === "invalid_date"
    ? undefined
    : day.eligibleStarts().find((entry) => entry.startTime === startTime);
  if (!slot) {
    return invalid(
      "That time is not a permitted 30-minute weekday start in Eastern Time. Check availability and propose an offered time.",
    );
  }
  const purpose = asString(args.purpose);
  return {
    proposalId: randomBytes(16).toString("hex"),
    callId,
    callerName,
    callbackNumber,
    date: slot.date,
    startTime: slot.startTime,
    endTime: slot.endTime,
    timezone: SCHEDULING_TIMEZONE,
    ...(purpose ? { purpose } : {}),
  };
}
