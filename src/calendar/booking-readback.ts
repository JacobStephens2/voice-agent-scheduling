import type { prepareSpokenReadback, ReadbackField } from "./spoken-readback.js";

/** UTF-16 length of one response's retained Readback transcript. */
export const READBACK_TRANSCRIPT_LIMIT = 2000;

type SpokenFields = ReturnType<typeof prepareSpokenReadback>["fields"];

/** Call-scoped observation; closing releases speech without revoking confirmation. */
export interface ReadbackHandle {
  observe(event: Readonly<Record<string, unknown>>): void;
  close(): void;
}

/** All transcript state and provenance live only for this verifier's lifetime. */
export function createBookingReadback(): {
  observe(
    event: Readonly<Record<string, unknown>>,
    fields: SpokenFields | undefined,
  ): readonly ReadbackField[] | undefined;
  close(): void;
} {
  const transcripts = new Map<string, HeldTranscript>();
  let closed = false;
  return {
    observe(event, fields) {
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
      if (response?.status !== "completed" || !fields) {
        return;
      }
      if (streamed?.overLimit) {
        return uncovered(fields);
      }
      const payload = completedPayloadTranscript(response);
      if (payload.overLimit) {
        return uncovered(fields);
      }
      // Stream and payload are separate witnesses, never a concatenated utterance.
      return missingReadbackFields(fields, [streamed ?? EMPTY_TRANSCRIPT, payload]);
    },
    close() {
      closed = true;
      transcripts.clear();
    },
  };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface HeldTranscript extends TranscriptWitness {
  readonly overLimit: boolean;
  /** Appended done transcript containing the deltas, while it remains the suffix. */
  readonly containmentSuffix?: string;
  /** Exact done restatement accepted without adding text at the ceiling. */
  readonly acceptedCeilingEdit?: string;
}

const EMPTY_TRANSCRIPT: HeldTranscript = { text: "", repeatedJoins: [], overLimit: false };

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

  const suffix = held.containmentSuffix;
  const wholeTextOffset = fragment.indexOf(held.text);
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
  return {
    ...held,
    text: held.text.slice(0, prefixLength) + fragment,
    repeatedJoins: replacesSuffix || acceptAsSmallEdit || copiesHeldText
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

function uncovered(fields: SpokenFields): readonly ReadbackField[] {
  return fields.map(({ field }) => field);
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
  transcripts.set(responseId, withTranscript);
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
    for (const part of content) {
      if (!part || typeof part !== "object") {
        continue;
      }
      const partTranscript = stringField((part as { transcript?: unknown }).transcript);
      held = retainTranscriptFragment(held, partTranscript);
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

/** Report gaps from the most complete single witness. */
function missingReadbackFields(
  fields: SpokenFields,
  sources: readonly TranscriptWitness[],
): readonly ReadbackField[] | undefined {
  let best: readonly ReadbackField[] | undefined;
  for (const source of uncontainedSources(sources)) {
    const missing = fields.filter((field) => !containsField(source, field)).map(({ field }) => field);
    if (!best || missing.length < best.length) {
      best = missing;
    }
  }
  return best;
}

/**
 * A source already contained in another is the same text with a cut at its
 * edge. That cut is not a field boundary. Near-copies where neither string
 * contains the other stay separate and are not concatenated.
 */
function uncontainedSources(sources: readonly TranscriptWitness[]): TranscriptWitness[] {
  let kept: TranscriptWitness[] = [];
  for (const source of sources) {
    if (source.text.length === 0) {
      continue;
    }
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
  { pattern, accepts }: SpokenFields[number],
): boolean {
  pattern.lastIndex = 0;
  for (const match of witness.text.matchAll(pattern)) {
    const spoken = match[0];
    const end = match.index + spoken.length;
    if (
      (!accepts || accepts(spoken, witness.text.slice(0, match.index), witness.text.slice(end))) &&
      !repeatedJoinBlocksMatch(witness.text, match.index, spoken.length, witness.repeatedJoins)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Matches that start inside an exact copy must be witnessed in the earlier text.
 * At the leading edge, neither a copy nor an edited restatement opens a
 * field. A crossing match counts when one repeated code point finishes it.
 */
function repeatedJoinBlocksMatch(
  transcript: string,
  at: number,
  fieldLength: number,
  joins: readonly RepeatedFragmentJoin[],
): boolean {
  const end = at + fieldLength;
  for (const join of joins) {
    if (join.additionLength <= 0 || join.index < 0 || join.index > transcript.length) {
      continue;
    }
    const additionEnd = join.index + join.additionLength;
    if (at === join.index || (join.kind === "copy" && at > join.index && at < additionEnd)) {
      return true;
    }
    if (at < join.index && end > join.index) {
      const addition = transcript.slice(join.index, additionEnd);
      if (!(isSingleCodePoint(addition) && end === additionEnd)) {
        return true;
      }
    }
  }
  return false;
}

function isSingleCodePoint(text: string): boolean {
  if (text.length === 0 || text.length > 2) {
    return false;
  }
  const point = text.codePointAt(0);
  if (point === undefined || (point >= 0xd800 && point <= 0xdfff)) {
    return false;
  }
  return String.fromCodePoint(point) === text;
}
