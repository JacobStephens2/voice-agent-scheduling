import { SCHEDULING_TIMEZONE } from "./policy.js";

/** Maximum UTF-16 length of the spoken sentence or one retained transcript. */
const READBACK_TRANSCRIPT_LIMIT = 2000;

export interface ReadbackFields {
  readonly callerName: string;
  readonly callbackNumber: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly timezone: typeof SCHEDULING_TIMEZONE;
  readonly purpose?: string;
}

export type ReadbackField = keyof ReadbackFields;

/** Call-scoped observation; closing releases speech without revoking confirmation. */
export interface ReadbackHandle {
  observe(event: Readonly<Record<string, unknown>>): void;
  close(): void;
}

type ReadbackInstallation =
  | { readonly status: "installed"; readonly sentence: string }
  | { readonly status: "invalid"; readonly message: string };

export interface BookingReadback {
  installTarget(fields: ReadbackFields, referenceTime: Date): ReadbackInstallation;
  /** Undefined when there is no target, empty when Readback is complete. */
  missingFields(): readonly ReadbackField[] | undefined;
  clearTarget(): void;
  openObservation(): ReadbackHandle;
}

type ReadbackState =
  | { readonly status: "incomplete"; readonly missing: readonly ReadbackField[] }
  | {
      readonly status: "finished";
      readonly handleId: symbol;
      readonly responseId?: string;
      readonly itemIds: readonly string[];
    };

interface ReadbackTarget {
  readonly patterns: readonly FieldPattern[];
  readonly corrections: readonly CorrectionCheck[];
  state: ReadbackState;
}

/** Owns the current Readback target shared by one call's observation handles. */
export function createBookingReadback(): BookingReadback {
  let target: ReadbackTarget | undefined;

  return {
    installTarget(fields, referenceTime) {
      // Bound the variable text before compiling field patterns.
      if (fields.callerName.length + (fields.purpose?.length ?? 0) > READBACK_TRANSCRIPT_LIMIT) {
        return readbackTooLong();
      }
      const { sentence, patterns, corrections } = prepareSpokenReadback(fields, referenceTime);
      if (sentence.length > READBACK_TRANSCRIPT_LIMIT) {
        return readbackTooLong();
      }
      target = { patterns, corrections, state: uncovered(patterns) };
      return { status: "installed", sentence };
    },
    missingFields() {
      if (!target) return undefined;
      return target.state.status === "finished" ? [] : [...target.state.missing];
    },
    clearTarget() {
      target = undefined;
    },
    openObservation() {
      const transcripts = new Map<string, HeldTranscript>();
      const cutResponseIds = new Set<string>();
      const cutItemIds = new Set<string>();
      const handleId = Symbol();
      let closed = false;

      // Provider ids are scoped to the observation that earned Readback.
      const withdrawIfEarningCut = () => {
        if (target?.state.status !== "finished" || target.state.handleId !== handleId) {
          return;
        }
        const earning = target.state;
        const responseCut = earning.responseId !== undefined && cutResponseIds.has(earning.responseId);
        const itemCut = earning.itemIds.some((itemId) => cutItemIds.has(itemId));
        if (responseCut || itemCut) {
          target.state = uncovered(target.patterns);
        }
      };

      return {
        observe(event) {
          if (closed) {
            return;
          }
          if (
            typeof event.type === "string" &&
            event.type.startsWith("response.output_audio_transcript")
          ) {
            rememberOutputTranscript(transcripts, event);
            return;
          }
          if (event.type === "output_audio_buffer.cleared") {
            const responseId = stringField(event.response_id);
            const itemId = stringField(event.item_id);
            if (responseId) cutResponseIds.add(responseId);
            if (itemId) cutItemIds.add(itemId);
            withdrawIfEarningCut();
            return;
          }
          if (event.type === "conversation.item.truncated") {
            const itemId = stringField(event.item_id);
            if (itemId) cutItemIds.add(itemId);
            withdrawIfEarningCut();
            return;
          }
          if (event.type !== "response.done") {
            return;
          }
          const response =
            event.response && typeof event.response === "object"
              ? (event.response as { status?: unknown; id?: unknown })
              : undefined;
          const responseId = stringField(response?.id);
          const streamed = responseId ? transcripts.get(responseId) : undefined;
          if (responseId) {
            transcripts.delete(responseId);
          }
          if (response?.status !== "completed" || target?.state.status !== "incomplete") {
            return;
          }
          target.state = assessCompletedResponse(target, handleId, responseId, response, streamed);
          withdrawIfEarningCut();
        },
        close() {
          closed = true;
          transcripts.clear();
        },
      };
    },
  };
}

function readbackTooLong(): ReadbackInstallation {
  return {
    status: "invalid",
    message: `That name or purpose would make the readback longer than ${READBACK_TRANSCRIPT_LIMIT} characters. Ask for a shorter name or purpose.`,
  };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface HeldTranscript extends TranscriptWitness {
  readonly overLimit: boolean;
  readonly itemIds: readonly string[];
  /** Appended done transcript containing the deltas, while it remains the suffix. */
  readonly containmentSuffix?: string;
  /** Exact done restatement accepted without adding text at the ceiling. */
  readonly acceptedCeilingEdit?: string;
}

const EMPTY_TRANSCRIPT: HeldTranscript = { text: "", repeatedJoins: [], overLimit: false, itemIds: [] };

function withItemId(held: HeldTranscript, itemId: string): HeldTranscript {
  if (!itemId || held.itemIds.includes(itemId)) {
    return held;
  }
  return { ...held, itemIds: [...held.itemIds, itemId] };
}

/** Retain one fragment with its join provenance and remember any refused overflow. */
function retainTranscriptFragment(
  held: HeldTranscript,
  fragment: string,
  isDoneTranscript = false,
): HeldTranscript {
  if (held.overLimit || !fragment) {
    return held;
  }
  if (fragment.length > READBACK_TRANSCRIPT_LIMIT) {
    return { ...held, overLimit: true };
  }
  if (isDoneTranscript && fragment === held.acceptedCeilingEdit) {
    return held;
  }
  if (isDoneTranscript && isSameSpeech(held.text, fragment)) {
    return withConfirmedJoins(held);
  }

  const isNextWord = !isDoneTranscript && isOneWordAtMost(fragment);
  const suffix = held.containmentSuffix;
  const heldTextOffset = fragment.indexOf(held.text);
  // " Johnson" continues "John". It is not a longer copy of it.
  const wholeTextOffset = isNextWord && heldTextOffset > 0 ? -1 : heldTextOffset;
  const replacesSuffix = suffix !== undefined && wholeTextOffset === -1 && fragment.includes(suffix);
  const prefixLength = replacesSuffix ? held.text.length - suffix.length : held.text.length;
  const appendOverLimit = prefixLength + fragment.length > READBACK_TRANSCRIPT_LIMIT;
  const copiesHeldText = held.text.includes(fragment);
  if (appendOverLimit && copiesHeldText) {
    return held;
  }

  // A suffix replacement only needs the edit verdict if it would overflow.
  const acceptAsSmallEdit =
    (!replacesSuffix || appendOverLimit) &&
    isDoneTranscript &&
    held.text.length > 0 &&
    (!appendOverLimit || held.acceptedCeilingEdit === undefined) &&
    isSmallEdit(held.text, fragment);

  if (wholeTextOffset !== -1 && !acceptAsSmallEdit) {
    return {
      ...held,
      text: fragment,
      repeatedJoins: held.repeatedJoins.map((join) => ({ ...join, index: join.index + wholeTextOffset })),
      containmentSuffix: undefined,
    };
  }
  if (appendOverLimit) {
    return acceptAsSmallEdit ? { ...held, acceptedCeilingEdit: fragment } : { ...held, overLimit: true };
  }

  // Keep joins wholly within the retained prefix and mark any repeated boundary.
  const prefixJoins = replacesSuffix
    ? held.repeatedJoins.filter((join) => join.index + join.additionLength <= prefixLength)
    : held.repeatedJoins;
  const restatesHeldText = copiesHeldText && !isNextWord;
  return {
    ...held,
    text: held.text.slice(0, prefixLength) + fragment,
    repeatedJoins: replacesSuffix || acceptAsSmallEdit || restatesHeldText
      ? [...prefixJoins, {
          index: prefixLength,
          additionLength: fragment.length,
          kind: copiesHeldText && !replacesSuffix ? "copy" : "edit",
        }]
      : prefixJoins,
    containmentSuffix: replacesSuffix || (acceptAsSmallEdit && wholeTextOffset !== -1) ? fragment : undefined,
  };
}

/**
 * Speech repeats its own words, as in "two PM to two thirty PM", so a repeated
 * piece of at most one word is the next piece of speech, not a restatement.
 */
function isOneWordAtMost(fragment: string): boolean {
  return !/\S\s+\S/u.test(fragment);
}

/** Outer whitespace cannot open or close a field, so it does not count. */
function isSameSpeech(left: string, right: string): boolean {
  return left.trim() === right.trim();
}

/** One unbroken transcript of the same speech shows that every join was spoken. */
function withConfirmedJoins(held: HeldTranscript): HeldTranscript {
  return held.repeatedJoins.length ? { ...held, repeatedJoins: [] } : held;
}

/**
 * A done transcript is a small edit of the streamed deltas when the
 * code-point edits that turn one into the other are at most one eighth of
 * the shorter text. A longer continuation is not a small edit.
 */
function isSmallEdit(left: string, right: string): boolean {
  const leftPoints = Array.from(left);
  const rightPoints = Array.from(right);
  const shorter = Math.min(leftPoints.length, rightPoints.length);
  const longer = Math.max(leftPoints.length, rightPoints.length);
  const budget = Math.floor(shorter / 8);
  if (budget < 1 || longer - shorter > budget) {
    return false;
  }
  return editDistanceAtMost(leftPoints, rightPoints, budget);
}

function editDistanceAtMost(
  left: readonly string[],
  right: readonly string[],
  budget: number,
): boolean {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current: number[] = [row];
    let rowBest = row;
    const leftPoint = left[row - 1];
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = leftPoint === right[column - 1] ? 0 : 1;
      const value = Math.min(
        (current[column - 1] ?? budget + 1) + 1,
        (previous[column] ?? budget + 1) + 1,
        (previous[column - 1] ?? budget + 1) + substitution,
      );
      current.push(value);
      if (value < rowBest) {
        rowBest = value;
      }
    }
    if (rowBest > budget) {
      return false;
    }
    previous = current;
  }
  return (previous[right.length] ?? budget + 1) <= budget;
}

function uncovered(fields: readonly FieldPattern[]): ReadbackState {
  return { status: "incomplete", missing: fields.map(({ field }) => field) };
}

function rememberOutputTranscript(
  transcripts: Map<string, HeldTranscript>,
  event: { readonly [key: string]: unknown },
): void {
  const responseId = stringField(event.response_id);
  if (!responseId) {
    return;
  }
  const delta = stringField(event.delta);
  const doneTranscript = stringField(event.transcript);
  if (!delta && !doneTranscript) {
    return;
  }
  const withDelta = retainTranscriptFragment(transcripts.get(responseId) ?? EMPTY_TRANSCRIPT, delta);
  const withTranscript = retainTranscriptFragment(
    withDelta,
    doneTranscript,
    event.type === "response.output_audio_transcript.done",
  );
  transcripts.set(responseId, withItemId(withTranscript, stringField(event.item_id)));
}

function completedPayloadTranscript(response: unknown): HeldTranscript {
  if (!response || typeof response !== "object") {
    return EMPTY_TRANSCRIPT;
  }
  const output = (response as { output?: unknown }).output;
  if (!Array.isArray(output)) {
    return EMPTY_TRANSCRIPT;
  }
  let held = EMPTY_TRANSCRIPT;
  for (const item of output) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    const itemId = stringField((item as { id?: unknown }).id);
    for (const part of content) {
      if (!part || typeof part !== "object") {
        continue;
      }
      const partTranscript = stringField((part as { transcript?: unknown }).transcript);
      held = retainTranscriptFragment(held, partTranscript);
      if (partTranscript) {
        held = withItemId(held, itemId);
      }
      if (held.overLimit) {
        return held;
      }
    }
  }
  return held;
}

/**
 * A join where one transcript source appended a fragment it already contained.
 * `index` is the UTF-16 offset of that fragment. `additionLength` is its length.
 */
interface RepeatedFragmentJoin {
  readonly index: number;
  readonly additionLength: number;
  readonly kind: "copy" | "edit";
}

interface TranscriptWitness {
  readonly text: string;
  readonly repeatedJoins: readonly RepeatedFragmentJoin[];
}

/**
 * Only an eligible witness can finish Readback. Once it does, a cutoff
 * can name any copy that independently covered every field. A correction
 * counts from any copy, even one that is not eligible.
 */
function assessCompletedResponse(
  target: ReadbackTarget,
  handleId: symbol,
  responseId: string,
  response: unknown,
  streamedDeltas: HeldTranscript = EMPTY_TRANSCRIPT,
): ReadbackState {
  if (streamedDeltas.overLimit) return uncovered(target.patterns);
  const payload = completedPayloadTranscript(response);
  if (payload.overLimit) return uncovered(target.patterns);

  const payloadConfirms = payload.repeatedJoins.length === 0 && isSameSpeech(streamedDeltas.text, payload.text);
  const streamed = payloadConfirms ? withConfirmedJoins(streamedDeltas) : streamedDeltas;
  const sources = [streamed, payload].filter((source) => source.text.trim().length > 0);
  const eligible = uncontainedSources(sources);
  const itemIds = new Set<string>();
  let best: readonly ReadbackField[] | undefined;
  for (const source of sources) {
    const missing = target.patterns
      .filter((field) => !containsField(source, field))
      .map(({ field }) => field);
    if (eligible.includes(source) && (!best || missing.length < best.length)) {
      best = missing;
    }
    if (missing.length === 0) {
      for (const itemId of source.itemIds) itemIds.add(itemId);
    }
  }
  if (!best) return target.state;
  if (best.length) return { status: "incomplete", missing: best };
  const corrected = target.corrections
    .filter(({ isCorrected }) => sources.some((source) => isCorrected(source.text)))
    .flatMap(({ fields }) => fields);
  if (corrected.length) {
    return {
      status: "incomplete",
      missing: target.patterns.map(({ field }) => field).filter((field) => corrected.includes(field)),
    };
  }
  return { status: "finished", handleId, responseId: responseId || undefined, itemIds: [...itemIds] };
}

/**
 * A cut at the edge of a shorter copy can open a false field boundary.
 * Keep the first witness for equal text, since its joins can differ.
 */
function uncontainedSources(sources: readonly TranscriptWitness[]): TranscriptWitness[] {
  let kept: TranscriptWitness[] = [];
  for (const source of sources) {
    if (kept.some((existing) => existing.text.includes(source.text))) {
      continue;
    }
    kept = kept.filter((existing) => !source.text.includes(existing.text));
    kept.push(source);
  }
  return kept;
}

function containsField(
  witness: TranscriptWitness,
  { pattern, accepts }: FieldPattern,
): boolean {
  pattern.lastIndex = 0;
  for (const match of witness.text.matchAll(pattern)) {
    const spoken = match[0];
    const end = match.index + spoken.length;
    if (
      (!accepts || accepts(spoken, witness.text.slice(0, match.index), witness.text.slice(end))) &&
      !repeatedJoinBlocksMatch(match.index, spoken.length, witness.repeatedJoins)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Matches that start inside an exact copy must be witnessed in the earlier text.
 * Neither a copy nor an edited restatement opens a field at its leading edge
 * or finishes one that began before it.
 */
function repeatedJoinBlocksMatch(
  at: number,
  fieldLength: number,
  joins: readonly RepeatedFragmentJoin[],
): boolean {
  const end = at + fieldLength;
  for (const join of joins) {
    const startsInside = at > join.index && at < join.index + join.additionLength;
    const crossesInto = at < join.index && end > join.index;
    if (at === join.index || crossesInto || (join.kind === "copy" && startsInside)) {
      return true;
    }
  }
  return false;
}

interface FieldPattern {
  readonly field: ReadbackField;
  readonly pattern: RegExp;
  readonly accepts?: (text: string, before: string, after: string) => boolean;
}

/**
 * Finds a field that the agent stated correctly and then gave another value.
 * It reads the text without join provenance, so a correction inside a repeated
 * fragment still counts.
 */
interface CorrectionCheck {
  readonly fields: readonly ReadbackField[];
  readonly isCorrected: (text: string) => boolean;
}

const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const SMALL_NUMBERS = [
  ...DIGITS, "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINALS = [
  "", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth",
  "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth",
  "seventeenth", "eighteenth", "nineteenth", "twentieth", "twenty-first", "twenty-second",
  "twenty-third", "twenty-fourth", "twenty-fifth", "twenty-sixth", "twenty-seventh",
  "twenty-eighth", "twenty-ninth", "thirtieth", "thirty-first",
];
const EASTERN_YEAR = new Intl.DateTimeFormat("en-US", { timeZone: SCHEDULING_TIMEZONE, year: "numeric" });
const WEEKDAY_AND_MONTH = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long" });

// Match against the original transcript so each field keeps its UTF-16 span.
const FIELD_CHARACTER = String.raw`[\p{L}\p{N}\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}_]`;
const FIELD_START = `(?<!${FIELD_CHARACTER})`;
const FIELD_END = `(?!${FIELD_CHARACTER})`;
const WORD_SPACE = String.raw`[\s\p{Pd}]+`;
const FIELD_SPACE = String.raw`[\s\p{P}]+`;
const DIGIT_WORDS = [...DIGITS, "oh"];
const PHONE_PART = `(?:[0-9]+|${DIGIT_WORDS.join("|")})${FIELD_END}`;
// A period followed by whitespace ends the number. An inline period groups digits.
const PHONE_GROUP = String.raw`(?:[\s,()\p{Pd}]+|\.(?=\S))`;
const PHONE_PATTERN = String.raw`(?:\+\s*|plus[\s\p{Pd}]+)?${PHONE_PART}(?:${PHONE_GROUP}${PHONE_PART})*`;

const TENS_WORDS = TENS.filter(Boolean).join("|");
const UNIT_WORDS = DIGITS.slice(1).join("|");
const CARDINAL_PATTERN = `(?:[0-9]+|(?:${TENS_WORDS})(?:${WORD_SPACE}(?:${UNIT_WORDS}))?|${SMALL_NUMBERS.join("|")})`;
const HOUR_MINUTE_SEPARATOR = `(?:\\s*:\\s*|${WORD_SPACE})`;
const OCLOCK = String.raw`o[’'\s]*clock`;
const ZERO_MINUTES = `zero${WORD_SPACE}zero`;
const CLOCK_PATTERN = `${CARDINAL_PATTERN}(?:${HOUR_MINUTE_SEPARATOR}(?:${ZERO_MINUTES}|${CARDINAL_PATTERN})|${WORD_SPACE}${OCLOCK})?\\s*${meridiemPattern("[ap]")}`;
const RANGE_CONNECTOR = String.raw`\.?\s*(?:(?:to|through|until)\s+|[–—]\s*)`;
const PRECEDING_RANGE_START = new RegExp(`${FIELD_START}${CLOCK_PATTERN}${RANGE_CONNECTOR}$`, "iu");
const FOLLOWING_RANGE_END = new RegExp(`^${RANGE_CONNECTOR}${CLOCK_PATTERN}`, "iu");
const TIMEZONE_PATTERN = `Eastern(?:${WORD_SPACE}Time|${WORD_SPACE}(?:[a-z]+${WORD_SPACE}){1,3}Time)?`;
const EASTERN = new RegExp(`^Eastern(?:${WORD_SPACE}Time)?$`, "iu");

// Any value the agent could state for a field, used only to find corrections.
const MERIDIEM = meridiemPattern("[ap]");
const ANY_CLOCK = mentionPattern(
  `noon|midday|midnight|${CLOCK_PATTERN}|[0-9]{1,2}:[0-9]{2}|${CARDINAL_PATTERN}${WORD_SPACE}${OCLOCK}`,
);
const ANY_WEEKDAY = "(?:Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day";
const ANY_MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
const ANY_DAY = `(?:[0-9]{1,2}(?:st|nd|rd|th)?|${ORDINALS.slice(1).reverse().join("|").replaceAll("-", WORD_SPACE)}|${CARDINAL_PATTERN})${FIELD_END}`;
const ANY_MONTH_DAY = `(?:${ANY_MONTH}${WORD_SPACE}(?:the${WORD_SPACE})?${ANY_DAY}|(?:the${WORD_SPACE})?${ANY_DAY}${WORD_SPACE}of${WORD_SPACE}${ANY_MONTH})`;
const ANY_DATE = mentionPattern(`(?:${ANY_WEEKDAY}${FIELD_SPACE})?${ANY_MONTH_DAY}|${ANY_WEEKDAY}`);
const ANY_PHONE = mentionPattern(PHONE_PATTERN);
// A spoken date and hour can run together as up to eight digits.
const PHONE_DIGITS = 9;
const ANY_TIMEZONE = mentionPattern(
  `${TIMEZONE_PATTERN}|(?:Central|Mountain|Pacific|Atlantic|Alaska|Hawaii)(?:${WORD_SPACE}(?:Standard|Daylight))?${WORD_SPACE}Time|UTC|GMT|(?<=${MERIDIEM}[.,]?\\s+)(?:Central|Mountain|Pacific)`,
);
// Mentions are short, so only the nearby words decide how one was meant.
const MENTION_CONTEXT = 60;
const TAKEN_BACK = /\b(?:instead of|rather than|not|no longer)\s+(?:(?:at|from|on)\s+)?$/iu;
const STATED_AS_END = /\b(?:end(?:s|ing)?(?:\s+time)?(?:\s+is)?|until|till|through)[\s:,]*(?:(?:at|by)\s+)?$/iu;

function prepareSpokenReadback(fields: ReadbackFields, referenceTime: Date) {
  const year = Number(fields.date.slice(0, 4));
  const day = Number(fields.date.slice(8));
  const dateParts = WEEKDAY_AND_MONTH.formatToParts(new Date(`${fields.date}T12:00:00Z`));
  const weekday = dateParts.find((part) => part.type === "weekday")?.value ?? "";
  const month = dateParts.find((part) => part.type === "month")?.value ?? "";
  const includeYear = String(year) !== EASTERN_YEAR.format(referenceTime);
  const callback = callbackReadback(fields.callbackNumber);
  const start = timeReadback(fields.startTime);
  const end = timeReadback(fields.endTime);
  const date = `${weekday}, ${month} ${ORDINALS[day]}${includeYear ? `, ${spokenYear(year)}` : ""}`;
  const spokenDay = dayPattern(day);
  const monthFirst = `${month}${WORD_SPACE}(?:the${WORD_SPACE})?${spokenDay}`;
  const dayFirst = `(?:the${WORD_SPACE})?${spokenDay}${WORD_SPACE}of${WORD_SPACE}${month}${FIELD_END}`;
  const datePattern = `${weekday}${FIELD_SPACE}(?:${monthFirst}|${dayFirst})${yearPattern(year, includeYear)}`;
  const timezone = "Eastern Time";
  const sentence = `${fields.callerName}, callback number ${callback.spoken}, ${date}, ${start.spoken} to ${end.spoken} ${timezone}`;
  const patterns: FieldPattern[] = [
    fieldPattern("callerName", textPattern(fields.callerName)),
    fieldPattern("callbackNumber", PHONE_PATTERN, callback.accepts),
    fieldPattern("date", datePattern),
    fieldPattern("startTime", CLOCK_PATTERN, (text, before) => start.pattern.test(text) && !PRECEDING_RANGE_START.test(before)),
    fieldPattern("endTime", CLOCK_PATTERN, (text, _before, after) => end.pattern.test(text) && !FOLLOWING_RANGE_END.test(after)),
    fieldPattern("timezone", TIMEZONE_PATTERN, (text) => EASTERN.test(text)),
  ];
  if (fields.purpose) {
    patterns.push(fieldPattern("purpose", textPattern(fields.purpose)));
  }

  const callerWords = [fields.callerName, fields.purpose ?? ""].map((words) => mentionPattern(textPattern(words)));
  const fullDate = new RegExp(`^(?:${datePattern})${FIELD_END}`, "iu");
  const sameDate = new RegExp(`^(?:${weekday}${FIELD_SPACE})?(?:${monthFirst}|${dayFirst})${yearPattern(year, false)}`, "iu");
  const sameWeekday = new RegExp(`^${weekday}$`, "iu");
  const corrections: CorrectionCheck[] = [
    {
      fields: ["callbackNumber"],
      isCorrected: (text) => isValueCorrected(text, ANY_PHONE, callerWords, ({ spoken }) => {
        if (callback.accepts(spoken)) return "stated";
        return phoneDigits(spoken).length < PHONE_DIGITS ? "unrelated" : "different";
      }),
    },
    {
      fields: ["date"],
      isCorrected: (text) => isValueCorrected(text, ANY_DATE, callerWords, ({ spoken, after }) => {
        if (fullDate.test(spoken + after)) return "stated";
        return sameWeekday.test(spoken) || sameDate.test(spoken + after) ? "unrelated" : "different";
      }),
    },
    {
      fields: ["startTime", "endTime"],
      isCorrected: (text) => areTimesCorrected(text, callerWords, minuteOfDay(fields.startTime), minuteOfDay(fields.endTime)),
    },
    {
      fields: ["timezone"],
      isCorrected: (text) => isValueCorrected(text, ANY_TIMEZONE, callerWords, ({ spoken }) =>
        /^Eastern/iu.test(spoken) ? "stated" : "different"),
    },
  ];
  return { sentence: fields.purpose ? `${sentence}. Purpose: ${fields.purpose}` : sentence, patterns, corrections };
}

interface Mention {
  readonly spoken: string;
  readonly before: string;
  readonly after: string;
  /** Inside the caller's name or purpose, which may hold any value. */
  readonly isCallerWords: boolean;
}

function mentionPattern(source: string): RegExp {
  return new RegExp(`${FIELD_START}(?:${source})${FIELD_END}`, "giu");
}

function findMentions(text: string, pattern: RegExp, callerWords: readonly RegExp[]): Mention[] {
  const quoted = callerWords.flatMap((words) => [...text.matchAll(words)])
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  return [...text.matchAll(pattern)].map((match) => {
    const start = match.index;
    const end = start + match[0].length;
    return {
      spoken: match[0],
      before: text.slice(Math.max(0, start - MENTION_CONTEXT), start),
      after: text.slice(end, end + MENTION_CONTEXT),
      isCallerWords: quoted.some((quote) => start < quote.end && quote.start < end),
    };
  });
}

/** True when the last full statement of a value is followed by a different one. */
function isValueCorrected(
  text: string,
  pattern: RegExp,
  callerWords: readonly RegExp[],
  compare: (mention: Mention) => "stated" | "different" | "unrelated",
): boolean {
  let corrected = false;
  let stated = false;
  for (const mention of findMentions(text, pattern, callerWords)) {
    const verdict = compare(mention);
    if (verdict === "stated" && !TAKEN_BACK.test(mention.before)) {
      stated = true;
      corrected = false;
    } else if (verdict !== "unrelated" && !mention.isCallerWords) {
      corrected = stated;
    }
  }
  return corrected;
}

/**
 * The two times share one kind of mention, so they are read as a pair. Another
 * time cancels the pair until both are stated again. The end time alone, as in
 * "actually, two thirty PM", moves the start unless it is stated as the end.
 */
function areTimesCorrected(text: string, callerWords: readonly RegExp[], start: number, end: number): boolean {
  let everStated = false;
  let startStated = false;
  let endStated = false;
  let followsStart = false;
  for (const mention of findMentions(text, ANY_CLOCK, callerWords)) {
    const minutes = clockMinutes(mention.spoken);
    if (!minutes.length) {
      // An unreadable time may be a garbled start, so an end time can follow it.
      followsStart = true;
      continue;
    }
    const asEnd = STATED_AS_END.test(mention.before) || PRECEDING_RANGE_START.test(mention.before);
    const asStart = FOLLOWING_RANGE_END.test(mention.after);
    const takenBack = TAKEN_BACK.test(mention.before);
    const isStart: boolean = minutes.includes(start) && !asEnd && !takenBack;
    const isEnd: boolean = minutes.includes(end) && !asStart && !takenBack &&
      (asEnd || followsStart || !(startStated && endStated));
    if (!isStart && !isEnd) {
      if (mention.isCallerWords) continue;
      startStated = false;
      endStated = false;
    }
    startStated ||= isStart;
    endStated ||= isEnd;
    followsStart = isStart && !mention.isCallerWords;
    everStated ||= startStated && endStated;
  }
  return everStated && !(startStated && endStated);
}

function minuteOfDay(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

/** Minutes of the day a spoken clock time can mean. Both halves when AM/PM is left out. */
function clockMinutes(spoken: string): number[] {
  const text = spoken.toLowerCase();
  if (text === "noon" || text === "midday") return [12 * 60];
  if (text === "midnight") return [0];
  const meridiem = /([ap])[.\s]*m$/u.exec(text);
  const numbers: number[] = [];
  let afterTens = false;
  for (const word of text.slice(0, meridiem?.index).match(/[0-9]+|[a-z]+/gu) ?? []) {
    const value = /^[0-9]/u.test(word) ? Number(word)
      : TENS.includes(word) ? TENS.indexOf(word) * 10 : SMALL_NUMBERS.indexOf(word);
    if (value === -1) continue;
    if (afterTens && value > 0 && value < 10) numbers.push((numbers.pop() ?? 0) + value);
    else numbers.push(value);
    afterTens = TENS.includes(word);
  }
  const [hour = -1, minute = 0] = numbers;
  if (hour < 0 || hour > 23 || minute > 59) return [];
  const morning = (hour % 12) * 60 + minute;
  if (meridiem) return hour < 1 || hour > 12 ? [] : [meridiem[1] === "a" ? morning : morning + 12 * 60];
  return hour < 1 || hour > 12 ? [hour * 60 + minute] : [morning, morning + 12 * 60];
}

function fieldPattern(field: ReadbackField, source: string, accepts?: FieldPattern["accepts"]): FieldPattern {
  return { field, pattern: new RegExp(`${FIELD_START}(?:${source})${FIELD_END}`, "giu"), accepts };
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textPattern(text: string): string {
  const words = text.match(/(?:[^\s\p{P}]|['’])+/gu) ?? [];
  const patterns = words.map((word) => word.split(/['’]+/u)
    .filter(Boolean)
    .map((part) => Array.from(part, escapePattern).join("['’]?"))
    .join(`(?:${FIELD_SPACE})?`)).filter(Boolean);
  return patterns.length ? patterns.join(FIELD_SPACE) : "(?!)";
}

function cardinal(number: number): string {
  if (number < 20) return SMALL_NUMBERS[number] ?? "";
  const remainder = number % 10;
  const tens = TENS[Math.floor(number / 10)];
  return remainder ? `${tens}-${DIGITS[remainder]}` : `${tens}`;
}

function numberPattern(number: number): string {
  return `(?:${number}|${cardinal(number).replace("-", WORD_SPACE)})`;
}

function dayPattern(day: number): string {
  const ordinal = ORDINALS[day] ?? "";
  const suffix = ordinal.slice(-2);
  const digits = `${day < 10 ? "0?" : ""}${day}(?:${suffix})?`;
  const dayWords = cardinal(day).replace("-", WORD_SPACE);
  const units = `(?:[1-9]|${DIGITS.slice(1).join("|")})${FIELD_END}`;
  const unitOrdinal = `(?:${ORDINALS.slice(1, 10).join("|")})${FIELD_END}`;
  // "thirty-one" is the 31st even when AM/PM follows immediately. A comma
  // still leaves "thirty, one PM" as the 30th at 1:00.
  const compoundDay = day === 20 || day === 30
    ? `(?!${WORD_SPACE}(?:${unitOrdinal}|${units}))`
    : "";
  return `(?:${digits}|${ordinal.replace("-", WORD_SPACE)}|${dayWords}${compoundDay})${FIELD_END}`;
}

function spokenYear(year: number): string {
  const century = Math.floor(year / 100);
  const remainder = year % 100;
  if (year >= 2000 && year < 2010) {
    return remainder ? `two thousand ${cardinal(remainder)}` : "two thousand";
  }
  if (remainder === 0) return `${cardinal(century)} hundred`;
  if (remainder < 10) return `${cardinal(century)} oh ${cardinal(remainder)}`;
  return `${cardinal(century)} ${cardinal(remainder)}`;
}

function yearPattern(year: number, required: boolean): string {
  const remainder = year % 100;
  const thousand = Math.floor(year / 1000);
  const withinThousand = year % 1000;
  const hundreds = Math.floor(withinThousand / 100);
  const thousandWords = [numberPattern(thousand), "thousand"];
  if (hundreds) thousandWords.push(numberPattern(hundreds), "hundred");
  if (remainder) thousandWords.push(numberPattern(remainder));
  const century = numberPattern(Math.floor(year / 100));
  const centuryWords = remainder === 0 ? "hundred" : remainder < 10
    ? `(?:0${remainder}|(?:oh|zero)${WORD_SPACE}${numberPattern(remainder)})`
    : numberPattern(remainder);
  const expected = `(?:${year}|${century}${WORD_SPACE}${centuryWords}|${thousandWords.join(WORD_SPACE)})${FIELD_END}`;
  const yearPrefix = `${FIELD_SPACE}(?:(?:of|in)${WORD_SPACE})?`;
  if (required) return `${yearPrefix}${expected}`;

  // An omitted year is valid. An explicitly spoken different year is not.
  const teens = SMALL_NUMBERS.slice(10).join("|");
  const pair = `(?:[0-9]{2}|(?:${TENS_WORDS})(?:${WORD_SPACE}(?:${UNIT_WORDS}))?|${teens})`;
  const anyYear = `(?:[0-9]{4}|(?:${DIGITS.slice(1).join("|")}|[1-9])${WORD_SPACE}thousand|${pair}${WORD_SPACE}(?:${pair}|hundred|(?:oh|zero)${WORD_SPACE}(?:${DIGIT_WORDS.join("|")}|[0-9])))${FIELD_END}`;
  // "year 2027" and "and twenty twenty-seven" are still a different year.
  const yearIntro = `${FIELD_SPACE}(?:[A-Za-z]+${WORD_SPACE}){0,4}`;
  return `(?:${yearPrefix}${expected}|(?!${yearIntro}${anyYear}(?!${WORD_SPACE}${meridiemPattern("[ap]")})))`;
}

function meridiemPattern(half: string): string {
  return String.raw`${half}[.\s]*m${FIELD_END}`;
}

function timeReadback(time: string): { spoken: string; pattern: RegExp } {
  const hour24 = Number(time.slice(0, 2));
  const hour = hour24 % 12 || 12;
  const minute = Number(time.slice(3));
  const meridiem = hour24 < 12 ? "AM" : "PM";
  const spoken = `${cardinal(hour)}${minute ? ` ${cardinal(minute)}` : ""} ${meridiem}`;
  const minutes = minute === 0
    ? `(?:${HOUR_MINUTE_SEPARATOR}(?:00|0|zero|${ZERO_MINUTES})|${WORD_SPACE}${OCLOCK})?`
    : `${HOUR_MINUTE_SEPARATOR}${numberPattern(minute)}`;
  const hourDigits = `${hour < 10 ? "0?" : ""}${hour}`;
  const pattern = `(?:${hourDigits}|${cardinal(hour)})${minutes}\\s*${meridiemPattern(meridiem === "AM" ? "a" : "p")}`;
  return { spoken, pattern: new RegExp(`^${pattern}$`, "iu") };
}

function callbackReadback(e164: string) {
  const national = e164.match(/^\+1([0-9]{3})([0-9]{3})([0-9]{4})$/);
  const digits = e164.slice(1);
  const spoken = national ? national.slice(1).join("-") : `plus ${[...digits].map((digit) => DIGITS[Number(digit)]).join(" ")}`;
  return {
    spoken,
    accepts(text: string): boolean {
      const received = phoneDigits(text);
      return received === digits || Boolean(national && !/^(?:\+|plus)/i.test(text) && received === digits.slice(1));
    },
  };
}

function phoneDigits(text: string): string {
  const parts = text.toLowerCase().match(/[0-9]+|[a-z]+/g) ?? [];
  return parts.filter((part) => part !== "plus").map((part) => {
    const digit = DIGIT_WORDS.indexOf(part);
    return digit === -1 ? part : String(digit % 10);
  }).join("");
}
