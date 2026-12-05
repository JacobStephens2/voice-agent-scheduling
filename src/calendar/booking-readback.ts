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
      return missingReadbackFields(fields, [
        streamed?.assembly ?? transcriptPiece(""),
        payload.assembly,
      ]);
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

interface TranscriptAssembly {
  readonly text: string;
  readonly repeatedJoins: readonly RepeatedFragmentJoin[];
  /**
   * When `text` ends with a done transcript that already contains the
   * streamed prefix, later fragments are compared to this suffix. The
   * doubled text must not become the containment key.
   */
  readonly containmentSuffix?: string;
}

/**
 * Join two fragments of one assistant transcript source. Append the later
 * fragment unless it already contains the text held for that source, in
 * which case keep the fragment. A fragment already contained in the held
 * text is still appended, and that join is recorded so a copied fragment
 * cannot mint a readback field. A done transcript that is a small edit of
 * the streamed deltas is appended even when one string contains the other,
 * and that join is recorded too. When that appended copy contains the
 * streamed text, a later fragment that contains the copy replaces it
 * instead of joining onto the doubled text. A done transcript that
 * continues the deltas, and distinct delta fragments, stay ordinary joins.
 * The streamed output-audio transcript and the completed response payload
 * are separate sources and must not be passed here together.
 */
function mergeTranscript(
  current: TranscriptAssembly,
  addition: TranscriptAssembly,
  options?: { readonly doneTranscript?: boolean; readonly skipSmallEdit?: boolean },
): TranscriptAssembly {
  if (!addition.text) {
    return current;
  }
  const containedCopy = containedDoneSuffix(current);
  if (
    containedCopy &&
    addition.text.includes(containedCopy) &&
    !addition.text.includes(current.text)
  ) {
    return replaceContainedDoneSuffix(current, addition, containedCopy);
  }
  const copiesHeldText = current.text.includes(addition.text);
  if (
    current.text &&
    options?.doneTranscript === true &&
    options.skipSmallEdit !== true &&
    isSmallEdit(current.text, addition.text)
  ) {
    const appended = appendTranscript(current, addition, copiesHeldText ? "copy" : "edit");
    if (addition.text.includes(current.text)) {
      return { ...appended, containmentSuffix: addition.text };
    }
    return appended;
  }
  if (addition.text.includes(current.text)) {
    if (!current.text) {
      return addition;
    }
    const offset = addition.text.indexOf(current.text);
    return {
      text: addition.text,
      repeatedJoins: [
        ...addition.repeatedJoins,
        ...current.repeatedJoins.map((join) => ({
          ...join,
          index: join.index + offset,
        })),
      ],
    };
  }
  return appendTranscript(current, addition, copiesHeldText ? "copy" : undefined);
}

function appendTranscript(
  current: TranscriptAssembly,
  addition: TranscriptAssembly,
  kind?: RepeatedFragmentJoin["kind"],
): TranscriptAssembly {
  const shift = current.text.length;
  const shifted = addition.repeatedJoins.map((join) => ({
    ...join,
    index: join.index + shift,
  }));
  return {
    text: current.text + addition.text,
    repeatedJoins: kind
      ? [
          ...current.repeatedJoins,
          { index: shift, additionLength: addition.text.length, kind },
          ...shifted,
        ]
      : [...current.repeatedJoins, ...shifted],
  };
}

/**
 * The doubled text ends with the done transcript. Return that copy only
 * while it is still the suffix the next fragment would join onto.
 */
function containedDoneSuffix(current: TranscriptAssembly): string | undefined {
  const suffix = current.containmentSuffix;
  if (!suffix || !current.text.endsWith(suffix)) {
    return undefined;
  }
  return suffix;
}

/**
 * Drop the appended done transcript and keep the streamed prefix beside
 * the later fragment. The boundary stays a repeated-fragment join, so the
 * copy seam cannot mint a field, and a field that was valid only on the
 * streamed prefix still has its original boundary.
 */
function replaceContainedDoneSuffix(
  current: TranscriptAssembly,
  addition: TranscriptAssembly,
  suffix: string,
): TranscriptAssembly {
  const prefixLength = current.text.length - suffix.length;
  if (prefixLength <= 0) {
    return addition;
  }
  const prefixJoins = current.repeatedJoins.filter(
    (join) =>
      join.index >= 0 &&
      join.additionLength > 0 &&
      join.index + join.additionLength <= prefixLength,
  );
  const appended = appendTranscript(
    { text: current.text.slice(0, prefixLength), repeatedJoins: prefixJoins },
    addition,
    "edit",
  );
  return { ...appended, containmentSuffix: addition.text };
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

function transcriptPiece(text: string): TranscriptAssembly {
  return { text, repeatedJoins: [] };
}

interface HeldTranscript {
  readonly assembly: TranscriptAssembly;
  readonly overLimit: boolean;
  /** Ceiling-sized small edit already compared for this source. */
  readonly acceptedCeilingEdit?: string;
}

function uncovered(fields: SpokenFields): readonly ReadbackField[] {
  return fields.map(({ field }) => field);
}

function hold(
  assembly: TranscriptAssembly,
  overLimit: boolean,
  acceptedCeilingEdit?: string,
): HeldTranscript {
  return acceptedCeilingEdit !== undefined
    ? { assembly, overLimit, acceptedCeilingEdit }
    : { assembly, overLimit };
}

/** Same contained-suffix gate mergeTranscript applies before measuring an edit. */
function ceilingReplace(current: TranscriptAssembly, addition: string): boolean {
  const containedCopy = containedDoneSuffix(current);
  return Boolean(
    containedCopy &&
    addition.includes(containedCopy) &&
    !addition.includes(current.text),
  );
}

/**
 * Keep one source's transcript at the ceiling. A done transcript that only
 * restates the retained text is not stored again when the extra copy would
 * pass the ceiling, so that Readback still counts. A ceiling-sized small edit
 * is compared once. Any other fragment that would pass the ceiling leaves the
 * response over the limit and is not retained.
 */
function retainTranscriptText(
  held: HeldTranscript,
  addition: string,
  options?: { readonly doneTranscript?: boolean },
): HeldTranscript {
  const current = held.assembly;
  if (!addition) {
    return hold(current, false, held.acceptedCeilingEdit);
  }
  if (
    addition.length > READBACK_TRANSCRIPT_LIMIT ||
    current.text.length > READBACK_TRANSCRIPT_LIMIT
  ) {
    return hold(current, true);
  }
  const ceiling = current.text.length + addition.length > READBACK_TRANSCRIPT_LIMIT;
  const replace = ceilingReplace(current, addition);
  if (ceiling && !replace && current.text.includes(addition)) {
    return hold(current, false, held.acceptedCeilingEdit);
  }
  if (
    options?.doneTranscript === true &&
    held.acceptedCeilingEdit !== undefined &&
    addition === held.acceptedCeilingEdit
  ) {
    return hold(current, false, held.acceptedCeilingEdit);
  }
  const merged = mergeTranscript(current, transcriptPiece(addition), {
    doneTranscript: options?.doneTranscript,
    skipSmallEdit: held.acceptedCeilingEdit !== undefined && ceiling,
  });
  if (merged.text.length <= READBACK_TRANSCRIPT_LIMIT) {
    return hold(merged, false, held.acceptedCeilingEdit);
  }
  if (current.text.includes(addition)) {
    return hold(current, false, held.acceptedCeilingEdit);
  }
  if (
    options?.doneTranscript === true &&
    held.acceptedCeilingEdit === undefined &&
    isSmallEdit(current.text, addition)
  ) {
    return hold(current, false, addition);
  }
  return hold(current, true);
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
  const existing = transcripts.get(responseId);
  if (existing?.overLimit) {
    return;
  }
  let held = retainTranscriptText(existing ?? { assembly: transcriptPiece(""), overLimit: false }, delta);
  if (!held.overLimit) {
    held = retainTranscriptText(held, doneTranscript, {
      doneTranscript: event.type === "response.output_audio_transcript.done",
    });
  }
  if (!held.assembly.text && !held.overLimit) {
    return;
  }
  transcripts.set(responseId, held);
}

function completedPayloadTranscript(response: unknown): HeldTranscript {
  const empty = { assembly: transcriptPiece(""), overLimit: false };
  if (!response || typeof response !== "object") {
    return empty;
  }
  const output = (response as { output?: unknown }).output;
  if (!Array.isArray(output)) {
    return empty;
  }
  let held = empty;
  for (const item of output) {
    if (held.overLimit || !item || typeof item !== "object") {
      continue;
    }
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (held.overLimit || !part || typeof part !== "object") {
        continue;
      }
      const partTranscript = stringField((part as { transcript?: unknown }).transcript);
      held = retainTranscriptText(held, partTranscript);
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
