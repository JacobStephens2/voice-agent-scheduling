import type { BookingCall, BookingTool, ToolDefinition } from "../session.js";
import type { TripPlanner, TripRecord } from "./planner.js";
import { missingFacts, spokenAmounts } from "./spoken-facts.js";
import type { StoredTripRecord, TripRecords } from "./trip-records.js";

const SPEECH_LIMIT = 4000;
const TRANSCRIPT_WAIT_MS = 2000;
const MAX_SPOKEN_CORRECTIONS = 3;
/** An estimate of the voice's pace, used only when the provider does not say how much audio was played. */
const SPOKEN_CHARACTERS_PER_SECOND = 15;
/** Talking over the last words of a readback still counts as having heard it. */
const HEARD_SHARE = 0.9;
/** A reply cut off within this many words did not ask the caller anything. */
const FRAGMENT_WORDS = 3;

const NO_ARGUMENTS = { type: "object", properties: {}, required: [] } as const;

const READ_BACK: ToolDefinition = {
  type: "function",
  name: "read_back",
  description: "Get the full plan to say aloud. Say its text word for word, then wait for the caller.",
  parameters: NO_ARGUMENTS,
};

const CONFIRM_PLAN: ToolDefinition = {
  type: "function",
  name: "confirm_plan",
  description: "Save the plan. Only after the read-back, when the caller clearly agreed.",
  parameters: NO_ARGUMENTS,
};

const SAVE_QUESTION = /\bsave (it|this|that|(this|that|the|your) (plan|trip))\b(?![^?]*\bor\b)[^.!?]*\?\s*$/i;
/** Nothing is ever booked on this line, so these are always wrong. */
const CLAIMS_BOOKED =
  /\b(im|is|are|youre|been|have|has|ive|weve|its|were|we|i)( \w+){0,2} (booked|reserved)\b(?! (up|solid|by|early|ahead|in advance|through))/;
const CLAIMS_SAVED =
  /\b(is|are|been|have|ive|weve|its|we|i)( \w+){0,2} saved\b(?! ((you|each|them|families|about)\b|\$|\d))/;
const DENIES = /\b(not|nothing|never|no|isnt|arent|cant|cannot|havent|hasnt|once|until|after|before|when|if)\b/;
const QUOTES_CALLER = /\b(budget|you said|you mentioned|you have|you wanted|limit|target|goal|hoping|under|below|over|above|short)\b/i;

interface CallerItem {
  /** Undefined until the provider returns the words; empty when it heard none. */
  words?: string;
  /** Place in the order of events, to tell whether the agent was already speaking. */
  readonly order: number;
  /** How many times the agent had spoken when the caller said this. */
  turn: number;
}

interface SaveQuestion {
  /** The caller's answer is what they say in this turn. */
  readonly turn: number;
  unheard: boolean;
}

interface HeardReadback {
  readonly version: string;
  readonly ids: readonly string[];
  readonly audioFrom: number;
  readonly length: number;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function spokenInResponse(response: Record<string, unknown>): { speech: string; itemIds: string[]; callsTool: boolean } {
  const speech: string[] = [];
  const itemIds: string[] = [];
  let callsTool = false;
  for (const item of Array.isArray(response.output) ? (response.output as Array<Record<string, unknown>>) : []) {
    if (item?.type === "function_call") callsTool = true;
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    const id = text(item.id);
    if (id) itemIds.push(id);
    for (const part of item.content as Array<Record<string, unknown>>) {
      const words = text(part?.transcript) ?? text(part?.text);
      if (words) speech.push(words);
    }
  }
  return { speech: speech.join(" "), itemIds, callsTool };
}

/**
 * Runs a trip planner on a phone call. The voice model speaks for itself, so
 * this listens to both sides: a plan is saved only when the agent was heard
 * stating every fact the planner listed and the caller's own words agree.
 */
export function createTripCalls(options: {
  readonly planner: TripPlanner;
  readonly records: TripRecords;
  readonly now?: () => Date;
  readonly transcriptWaitMs?: number;
}): BookingTool {
  const { planner, records } = options;
  const now = options.now ?? (() => new Date());
  const definitions = [...planner.tools, READ_BACK, CONFIRM_PLAN];

  return {
    definitions: () => definitions,
    openCall({ callId, referenceTime, callerNumber, notify }): BookingCall {
      const call = planner.openCall({ now: referenceTime ?? now() });
      const streamed = new Map<string, { speech: string; startedAt: number; order: number }>();
      const waiting = new Set<() => void>();
      const callerItems = new Map<string, CallerItem>();
      const callerAmounts = new Set<number>();
      const cuts = new Map<string, { at: number; playedMs?: number }>();
      let order = 0;
      let turn = 0;
      let question: SaveQuestion | undefined;
      let heard: HeardReadback | undefined;
      let audioFreeAt = 0;
      let corrections = 0;
      let unheardAnswers = 0;
      let yesChecked = true;
      let stored: { record: TripRecord; json: string } | undefined;
      let closed = false;

      const itemsFrom = (first: number, last = Infinity) =>
        [...callerItems.values()].filter((item) => item.turn >= first && item.turn <= last);
      const wordsOf = (items: readonly CallerItem[]) =>
        items.map((item) => item.words).filter(Boolean).join(" ");
      const pending = (items: readonly CallerItem[]) => items.some((item) => item.words === undefined);
      /** The agent spoke, so a new turn starts. Words begun while it was speaking belong to the new one. */
      const nextTurn = (spokeFrom: number) => {
        for (const item of callerItems.values()) {
          if (item.turn === turn && item.order > spokeFrom) item.turn = turn + 1;
        }
        turn += 1;
      };
      const wake = () => {
        for (const resume of [...waiting]) resume();
      };
      /** Waits a moment for the text of anything the caller has already said. */
      const callerSettled = async (first: number): Promise<void> => {
        const deadline = Date.now() + (options.transcriptWaitMs ?? TRANSCRIPT_WAIT_MS);
        while (!closed && pending(itemsFrom(first)) && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, deadline - Date.now());
            function done() {
              clearTimeout(timer);
              waiting.delete(done);
              resolve();
            }
            waiting.add(done);
          });
        }
      };

      const keep = () => {
        const record = call.record();
        if (!record) {
          if (stored) {
            save(stored.record, true);
            stored = undefined;
          }
          return;
        }
        const json = JSON.stringify(record);
        if (json !== stored?.json) {
          save(record, false);
          stored = { record, json };
        }
      };
      const save = (record: TripRecord, changedAfterYes: boolean) => {
        const row: StoredTripRecord = {
          ...record,
          callId,
          savedAt: now().toISOString(),
          yesChecked,
          changedAfterYes,
        };
        records.save(row);
      };

      const confirm = async () => {
        const asked = question;
        // An empty answer never agrees; the planner says what is still missing.
        if (!asked) return call.confirm("");
        await callerSettled(asked.turn);
        if (closed) return { saved: false, reason: "call_ended" };
        if (question !== asked) return call.confirm("");
        const sinceAsked = itemsFrom(asked.turn);
        const answer = wordsOf(itemsFrom(asked.turn, asked.turn));
        const all = wordsOf(sinceAsked);
        const notHeard = { saved: false, reason: "caller_not_heard", next: "Ask whether to save the plan once more." };
        if (all && pending(sinceAsked)) return notHeard;
        if (all) {
          if (!call.agrees(answer) || !call.agrees(all)) return call.confirm("");
          yesChecked = true;
          return call.confirm(all);
        }
        // The caller answered but the provider returned no words. Ask once
        // more. After a second answer like that, the plan is kept for a
        // person, marked as a yes nobody could check.
        if (itemsFrom(asked.turn, asked.turn).length === 0) return notHeard;
        if (!asked.unheard) {
          asked.unheard = true;
          unheardAnswers += 1;
        }
        if (unheardAnswers < 2) return notHeard;
        yesChecked = false;
        return call.confirm("yes");
      };

      /** Tells the agent to put right a made-up price or a false claim. Returns whether it stated a wrong price. */
      const checkSpeech = (speech: string, maySpeak: boolean): boolean => {
        const allowed = new Set(call.amounts());
        const price = call.price();
        let wrong: number[] | undefined;
        let claim = false;
        for (const sentence of speech.split(/(?<=[.!?])\s+/)) {
          const mayQuote = price === undefined || QUOTES_CALLER.test(sentence);
          wrong ??= spokenAmounts(sentence).find(
            (readings) => !readings.some((value) => allowed.has(value) || (mayQuote && callerAmounts.has(value))),
          );
          const plain = sentence.toLowerCase().replace(/['\u2019]/g, "");
          claim ||=
            !plain.trimEnd().endsWith("?") &&
            !DENIES.test(plain) &&
            (CLAIMS_BOOKED.test(plain) || (!call.record() && CLAIMS_SAVED.test(plain)));
        }
        if (wrong || claim) {
          corrections += 1;
          notify?.(
            wrong
              ? `You said $${wrong[0]}, which no tool gave you. Tell the caller you misspoke, ` +
                  (price === undefined ? "and that there is no price yet." : `and that the estimate is $${price} a student.`)
              : call.record()
                ? "You said something is booked, and it is not. Tell the caller the plan is saved and nothing is booked yet."
                : "You said something is saved or booked, and it is not. Tell the caller nothing is saved or booked yet.",
            { speak: maySpeak && corrections <= MAX_SPOKEN_CORRECTIONS },
          );
        }
        return wrong !== undefined;
      };

      /** Counts the readback as heard, or not, from how much of it was played before the caller cut in. */
      const judgeReadback = () => {
        if (!heard) return;
        const found = heard.ids.flatMap((id) => cuts.get(id) ?? []);
        const cut = found.find((entry) => entry.playedMs !== undefined) ?? found[0];
        const needed = (heard.length / SPOKEN_CHARACTERS_PER_SECOND) * 1000 * HEARD_SHARE;
        if (cut && (cut.playedMs ?? cut.at - heard.audioFrom) < needed) {
          call.readbackCut();
        } else {
          call.readbackHeard(heard.version);
        }
      };

      const responseDone = (event: Readonly<Record<string, unknown>>) => {
        const response = (event.response ?? {}) as Record<string, unknown>;
        const responseId = text(response.id);
        const live = responseId ? streamed.get(responseId) : undefined;
        if (responseId) streamed.delete(responseId);
        const final = spokenInResponse(response);
        const speech = (final.speech || live?.speech || "").slice(0, SPEECH_LIMIT);
        if (!speech) return;
        const completed = response.status === "completed";
        const audioFrom = Math.max(live?.startedAt ?? Date.now(), audioFreeAt);
        audioFreeAt = audioFrom + (speech.length / SPOKEN_CHARACTERS_PER_SECOND) * 1000;
        if (completed || speech.trim().split(/\s+/).length > FRAGMENT_WORDS) nextTurn(live?.order ?? order);
        // When the caller is already speaking, the provider answers them by itself.
        const callerSpeaking = itemsFrom(turn).length > 0;
        if (checkSpeech(speech, completed && !final.callsTool && !callerSpeaking)) {
          call.readbackCut();
          heard = undefined;
          question = undefined;
          return;
        }
        if (!completed) return;
        const readback = call.readback();
        if (readback && missingFacts(speech, readback.facts).length === 0) {
          if (readback.version !== heard?.version) unheardAnswers = 0;
          heard = {
            version: readback.version,
            ids: [...(responseId ? [responseId] : []), ...final.itemIds],
            audioFrom,
            length: speech.length,
          };
          judgeReadback();
          question = { turn, unheard: false };
        } else if (SAVE_QUESTION.test(speech)) {
          question = { turn, unheard: false };
        }
      };

      const cutOff = (event: Readonly<Record<string, unknown>>) => {
        const playedMs = typeof event.audio_end_ms === "number" ? event.audio_end_ms : undefined;
        const at = Date.now();
        for (const id of [text(event.response_id), text(event.item_id)]) {
          if (id) cuts.set(id, { at, playedMs: playedMs ?? cuts.get(id)?.playedMs });
        }
        audioFreeAt = at;
        if (heard?.ids.some((id) => id === event.response_id || id === event.item_id)) judgeReadback();
      };

      return {
        async execute(name, args) {
          if (name === "read_back") {
            const readback = call.readback();
            return readback
              ? { say_word_for_word: readback.text }
              : { error: "no_quote_yet", next: "Collect what is still needed first." };
          }
          let result: unknown;
          if (name === "confirm_plan") {
            result = await confirm();
          } else {
            if (call.awaitingContact()) await callerSettled(0);
            const { use_calling_number: useCallingNumber, ...rest } = args;
            result = call.execute(name, {
              ...rest,
              ...(useCallingNumber === true && callerNumber ? { caller_phone: callerNumber } : {}),
            });
          }
          keep();
          return result;
        },
        observe(event) {
          if (closed) return;
          order += 1;
          const type = String(event.type);
          if (type.startsWith("response.output_audio_transcript")) {
            const responseId = text(event.response_id);
            const delta = text(event.delta);
            if (!responseId || !delta) return;
            const live = streamed.get(responseId) ?? { speech: "", startedAt: Date.now(), order };
            live.speech = (live.speech + delta).slice(0, SPEECH_LIMIT);
            streamed.set(responseId, live);
            return;
          }
          const itemId = text(event.item_id);
          if (type.startsWith("input_audio_buffer.")) {
            if (itemId && !callerItems.has(itemId)) callerItems.set(itemId, { order, turn });
            return;
          }
          if (type.startsWith("conversation.item.input_audio_transcription.")) {
            const words = (text(event.transcript) ?? "").trim().slice(0, SPEECH_LIMIT);
            const id = itemId ?? `unnamed-${callerItems.size}`;
            const item = callerItems.get(id) ?? { order, turn };
            item.words = words;
            callerItems.set(id, item);
            if (words) {
              unheardAnswers = 0;
              for (const value of spokenAmounts(words).flat()) callerAmounts.add(value);
              call.callerSaid(words);
            }
            wake();
            return;
          }
          if (type === "response.done") responseDone(event);
          if (type === "output_audio_buffer.cleared" || type === "conversation.item.truncated") cutOff(event);
        },
        close() {
          closed = true;
          wake();
          streamed.clear();
          callerItems.clear();
          cuts.clear();
        },
      };
    },
  };
}
