import type { TripPlanner, TripRecord } from "../src/trip/planner.js";

/** A made-up planner. The real one and its prices live outside this repository. */
export function fakeTripPlanner(): TripPlanner {
  return {
    tools: [
      {
        type: "function",
        name: "update_trip",
        description: "Record facts.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    ],
    instructions: ({ maxMinutes }) => `You plan trips. Calls end after ${maxMinutes} minutes.`,
    openCall() {
      const state: Record<string, unknown> = {};
      let version = 0;
      let read = 0;
      let agreed = 0;
      const price = () => (state.students ? Number(state.students) * 10 + 600 : undefined);
      const agrees = (words: string) => /^yes/i.test(words) && !/\b(but|no)\b/i.test(words);
      const saved = () => agreed > 0 && agreed === version && Boolean(state.caller_phone);
      return {
        execute(_name, args) {
          if (args.students !== undefined) version += 1;
          Object.assign(state, args);
          return { price: price(), saved: saved() };
        },
        readback() {
          return state.students
            ? {
                version: String(version),
                text: `Your trip is May 12 for ${state.students} students at $${price()} a student. Shall I save this plan?`,
                facts: ["May 12", `${state.students} students`, `$${price()}`, "save this plan"],
              }
            : undefined;
        },
        readbackHeard: (heard) => {
          if (heard === String(version)) read = version;
        },
        readbackCut: () => {
          read = 0;
        },
        callerSaid: () => {},
        awaitingContact: () => agreed > 0 && !saved(),
        agrees,
        confirm(words) {
          if (read !== version || version === 0) return { saved: false, reason: "say_readback_first" };
          if (!agrees(words)) return { saved: false, reason: "unclear" };
          agreed = version;
          return saved() ? { saved: true } : { saved: false, reason: "need_contact" };
        },
        amounts: () => [price()].filter((value): value is number => value !== undefined),
        price,
        record: (): TripRecord | undefined =>
          saved()
            ? { kind: "plan", callerName: "Pat", contact: String(state.caller_phone), details: { students: state.students } }
            : undefined,
      };
    },
  };
}
