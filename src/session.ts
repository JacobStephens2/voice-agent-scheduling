import { SCHEDULING_TIMEZONE } from "./calendar/policy.js";
import { REQUIRED_MODEL, REQUIRED_REASONING_EFFORT, resolveVoiceModel } from "./voice-model.js";

export { REQUIRED_MODEL, REQUIRED_REASONING_EFFORT, resolveVoiceModel } from "./voice-model.js";

export interface ToolDefinition {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    readonly type: "object";
    readonly properties: Record<string, unknown>;
    readonly required: readonly string[];
  };
}

export interface AvailabilityTool {
  definition(): ToolDefinition;
  execute(
    args: { date?: string; timezone?: string },
    options?: { referenceTime?: Date },
  ): unknown | Promise<unknown>;
}

export interface BookingReconciliation {
  readonly operationId: string;
  readonly eventId: string;
  readonly status: string;
  readonly eventExists: boolean;
}

export interface BookingTool {
  definitions(): readonly ToolDefinition[];
  openCall(options: {
    callId: string;
    referenceTime?: Date;
    /** Supplied only to a line with its own CallScript. */
    callerNumber?: string;
    /** Supplied only to a line with its own CallScript. */
    notify?: (text: string, options: { speak: boolean }) => void;
  }): BookingCall;
  reconcileUnresolvedOperations?(): Promise<readonly BookingReconciliation[]>;
}

export interface BookingCall {
  execute(
    name: string,
    args: Record<string, unknown>,
  ): unknown | Promise<unknown>;
  observe(event: Readonly<Record<string, unknown>>): void;
  close(): void;
}

/** What a line other than the scheduling line tells the voice model. */
export interface CallScript {
  instructions(options: { now: Date; maxDurationMs: number }): string;
  /** Asks the provider for text of the caller's speech, held in memory by the call's tool. */
  readonly inputTranscriptionModel?: string;
  /** Said to the model shortly before, and at, the duration limit. */
  readonly warningNotice: string;
  readonly limitNotice: string;
}

export interface RealtimeSocket {
  send(data: string): void;
  close(): void;
  on(event: "message" | "close" | "error", listener: (...args: unknown[]) => void): void;
}

export type ConnectWebSocket = (
  url: string,
  headers: Record<string, string>,
) => RealtimeSocket;

export interface SessionOutcome {
  readonly callId: string;
  readonly status: "completed" | "failed";
  readonly modelVerified?: string;
  readonly modelReported?: string;
  readonly reasoningVerified?: string;
  readonly toolRoundTrips: number;
  readonly durationMs: number;
  readonly durationWarningSent: boolean;
  /**
   * True only when provider hangup resolved within the fixed session-timer bound.
   * False means hangup failed or was still pending. A later result is not success.
   */
  readonly hangupSucceeded?: boolean;
  readonly error?: string;
}

const DEFAULT_MAX_DURATION_MS = 10 * 60 * 1000;
const DEFAULT_WARNING_LEAD_MS = 60 * 1000;
/** Fixed bound for a successful provider hangup. Not an environment setting. */
const HANGUP_SUCCESS_BOUND_MS = 10_000;

const DURATION_LIMIT_REACHED = "duration_limit_reached";
export const COORDINATOR_ERROR_MESSAGE = "Coordinator unhandled error";

function callLimitLabel(maxDurationMs: number): string {
  return `${Math.max(1, Math.round(maxDurationMs / 60_000))}-minute`;
}

function durationLimitInstructions(maxDurationMs: number): string {
  return (
    `Scheduling calls end after ${callLimitLabel(maxDurationMs)}. Give the caller a brief warning ` +
    "shortly beforehand, wrap up the current point, and do not start a new booking confirmation after the cutoff."
  );
}

const AVAILABILITY_INSTRUCTIONS = [
  "You are Jacob's scheduling assistant.",
  "You help callers learn Jacob's availability and arrange 30-minute phone appointments.",
  "Identify yourself as Jacob's scheduling assistant.",
  "When the caller asks about availability, use the check_availability tool with the exact date in YYYY-MM-DD format.",
  "Offer a few of the returned times by name and always state the timezone (Eastern Time, America/New_York).",
  "If the caller asks about another timezone, call the tool again with that timezone and share the converted times.",
  "If a date is ambiguous, ask the caller to clarify it instead of guessing.",
  "If the caller corrects a date or timezone, check the corrected details and offer the new options.",
  "Never describe Jacob's existing events; only share the available times the tool returns.",
  "If the tool reports no availability or that the calendar cannot be reached, say so honestly and invite the caller to try another date or try again later.",
].join(" ");

const BOOKING_INSTRUCTIONS = [
  "Collect the caller's name and a callback number they speak and confirm. The callback number may differ from the number that placed this call. Purpose is optional. Do not request an email address.",
  "After the caller chooses an offered time and has confirmed their callback number, call propose_appointment with their name, confirmed callback number, date, Eastern start time, and optional purpose.",
  "Say the readback string from propose_appointment word for word. It already contains the name, callback number, date, start and end times, timezone, and any purpose in spoken form.",
  "A material correction of name, callback number, date, time, timezone, or purpose requires a new propose_appointment and a fresh complete readback. Do not reuse an earlier proposalId.",
  "Call confirm_appointment only after you finished the full readback and the caller explicitly agrees. Pass that proposal's proposalId and confirmed true.",
  "Do not call confirm_appointment for unclear assent, background speech, an interrupted readback, a refusal, or if the caller has not clearly agreed. Interrupted readback requires a fresh complete readback first.",
  "If confirm_appointment returns readback_incomplete, give one fresh complete readback of the current proposal's readback string, even if missingFields lists only some fields. Ask for explicit agreement again before retrying. Never mention the system, a rejection, or internal checks to the caller. If confirmation for the same proposal returns readback_incomplete again, apologize, say you cannot complete the booking right now, and invite the caller to try again later.",
  "If confirm_appointment returns that the time is unavailable because the time was taken, offer fresh alternatives from check_availability. Do not claim the appointment was booked.",
  "If confirm_appointment returns that the callback number already has an upcoming appointment, relay that changes go through Jacob directly and do not offer a new booking or fresh alternatives.",
  "If confirm_appointment reports the result is inconclusive, say honestly that the booking could not be confirmed and offer to try the same time again or pick another time. Never say an inconclusive appointment is booked.",
  "If confirm_appointment reports the appointment is booked, tell the caller it is booked and that Jacob will call the confirmed callback number at the agreed time. Do not send or promise any automated callback, message, or email.",
  "Never say the appointment is booked unless confirm_appointment reported that the calendar event exists.",
].join(" ");

const easternDateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: SCHEDULING_TIMEZONE,
  weekday: "long",
  year: "numeric",
  month: "long",
  day: "numeric",
});

/**
 * Anchor relative days ("this coming Monday", "tomorrow") to the call's
 * date. Without this the model must produce YYYY-MM-DD tool dates with no
 * knowledge of today, so it cannot resolve them.
 */
function dateAnchorInstructions(now: Date): string {
  return (
    `Today is ${easternDateFormat.format(now)} in Eastern Time (America/New_York). ` +
    `When the caller names a relative day such as "this coming Monday", "next Friday", or "tomorrow", ` +
    `resolve it against today's date and call the tools with the resulting YYYY-MM-DD date. ` +
    `If their words could mean two different dates, ask them to confirm the exact date instead of guessing.`
  );
}

function sessionInstructions(
  booking: BookingTool | undefined,
  maxDurationMs: number,
  now: Date,
): string {
  const durationInstructions = durationLimitInstructions(maxDurationMs);
  const dateAnchor = dateAnchorInstructions(now);
  if (!booking) {
    return `${AVAILABILITY_INSTRUCTIONS} ${dateAnchor} ${durationInstructions} Do not claim that an appointment has been booked or written to a calendar.`;
  }
  return `${AVAILABILITY_INSTRUCTIONS} ${BOOKING_INSTRUCTIONS} ${dateAnchor} ${durationInstructions}`;
}

export function sipRealtimeUrl(callId: string): string {
  const url = new URL("wss://api.x.ai/v1/realtime");
  url.searchParams.set("call_id", callId);
  url.searchParams.set("reasoning.effort", REQUIRED_REASONING_EFFORT);
  return url.toString();
}

function websocketFailure(error: unknown, prefix = "WebSocket error"): string {
  try {
    return `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
  } catch {
    return prefix;
  }
}

function sessionUpdatePayload(
  availabilityTool: AvailabilityTool | undefined,
  booking: BookingTool | undefined,
  script: CallScript | undefined,
  maxDurationMs: number,
  now: Date,
): string {
  return JSON.stringify({
    type: "session.update",
    session: {
      voice: "ara",
      reasoning: { effort: REQUIRED_REASONING_EFFORT },
      turn_detection: {
        type: "server_vad",
        threshold: 0.5,
        prefix_padding_ms: 300,
        silence_duration_ms: 200,
      },
      // The scheduling line omits audio.input.transcription. xAI emits live
      // input transcripts only when audio.input.transcription.model is set;
      // this service never stores speech, transcripts, or recordings.
      ...(script?.inputTranscriptionModel
        ? { audio: { input: { transcription: { model: script.inputTranscriptionModel } } } }
        : {}),
      instructions: script
        ? script.instructions({ now, maxDurationMs })
        : sessionInstructions(booking, maxDurationMs, now),
      tools: [
        ...(availabilityTool ? [availabilityTool.definition()] : []),
        ...(booking?.definitions() ?? []),
      ],
    },
  });
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? "{}")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // The model sometimes emits invalid JSON; treat that as empty args.
  }
  return {};
}

function functionOutputMessages(toolCallId: string, result: unknown): string[] {
  return [
    JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: toolCallId,
        output: JSON.stringify(result),
      },
    }),
    JSON.stringify({ type: "response.create" }),
  ];
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function eventText(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof Buffer) {
    return data.toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (typeof data === "object" && data && "data" in data) {
    return eventText((data as { data: unknown }).data);
  }
  return undefined;
}

function durationNoticePayload(text: string): string {
  return JSON.stringify({
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "system",
      content: [{ type: "input_text", text }],
    },
  });
}

export async function requestBestEffortHangup(
  callId: string,
  hangupCall?: (callId: string) => Promise<void>,
): Promise<void> {
  try {
    await hangupCall?.(callId);
  } catch {
    // Local cleanup continues if the provider is unavailable.
  }
}

/** True only when hangup settles before the session-timer bound. A later result is ignored. */
function hangupSucceededWithinBound(
  callId: string,
  hangupCall: ((callId: string) => Promise<void>) | undefined,
): Promise<boolean> {
  if (!hangupCall) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let decided = false;
    const timer = setTimeout(() => {
      if (decided) {
        return;
      }
      decided = true;
      resolve(false);
    }, HANGUP_SUCCESS_BOUND_MS);
    const finish = (succeeded: boolean) => {
      if (decided) {
        return;
      }
      decided = true;
      clearTimeout(timer);
      resolve(succeeded);
    };
    let attempt: Promise<unknown>;
    try {
      attempt = Promise.resolve(hangupCall(callId));
    } catch {
      attempt = Promise.reject(new Error("Provider hangup was rejected"));
    }
    attempt.then(
      () => finish(true),
      () => finish(false),
    );
  });
}

export function runTelephoneSession(options: {
  callId: string;
  apiKey: string;
  availabilityTool?: AvailabilityTool;
  booking?: BookingTool;
  script?: CallScript;
  /** Passed to the call's tool only when the line has its own script. */
  callerNumber?: string;
  connectWebSocket: ConnectWebSocket;
  hangupCall?: (callId: string) => Promise<void>;
  referenceTime?: Date;
  maxDurationMs?: number;
  warningLeadMs?: number;
}): Promise<SessionOutcome> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let modelVerified: string | undefined;
    let modelReported: string | undefined;
    let reasoningVerified: string | undefined;
    let toolRoundTrips = 0;
    let finished = false;
    let warningSent = false;
    let socket: RealtimeSocket | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let warningTimeout: NodeJS.Timeout | undefined;
    const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    const warningLeadMs = options.warningLeadMs ?? DEFAULT_WARNING_LEAD_MS;
    let bookingCall: BookingCall | undefined;
    const limitLabel = callLimitLabel(maxDurationMs);

    const finish = (
      status: SessionOutcome["status"],
      reason?: string | (() => string),
      durationOverrideMs?: number,
    ) => {
      if (finished) {
        return;
      }
      finished = true;
      const durationMs = durationOverrideMs ?? Date.now() - startedAt;
      let error = typeof reason === "function" ? reason() : reason;
      if (error === DURATION_LIMIT_REACHED) {
        try {
          socket?.send(
            durationNoticePayload(
              options.script?.limitNotice ?? `The ${limitLabel} scheduling-call limit is reached. Do not accept a new booking confirmation; politely close the scheduling call.`,
            ),
          );
        } catch (sendError) {
          status = "failed";
          error = websocketFailure(sendError);
        }
      }
      clearTimeout(timeout);
      clearTimeout(warningTimeout);
      try {
        bookingCall?.close();
      } catch {
        if (status === "completed") {
          status = "failed";
          error = COORDINATOR_ERROR_MESSAGE;
        }
      }
      const hangupSucceeded = hangupSucceededWithinBound(options.callId, options.hangupCall);
      try {
        socket?.close();
      } catch {
        // The provider socket may already be closed.
      }
      void hangupSucceeded.then((succeeded) => {
        resolve({
          callId: options.callId,
          status,
          modelVerified,
          modelReported,
          reasoningVerified,
          toolRoundTrips,
          durationMs,
          durationWarningSent: warningSent,
          hangupSucceeded: succeeded,
          error,
        });
      });
    };

    // Used only by notify, which the scheduling line does not receive.
    let responseActive = false;
    let speakWhenIdle = false;

    const failWebSocket = (error: unknown, prefix?: string) => {
      finish("failed", () => websocketFailure(error, prefix));
    };

    const sendWhileActive = (message: string) => {
      if (!finished) {
        socket?.send(message);
      }
    };

    const handleTool = async (event: Record<string, unknown>) => {
      const { name, call_id: toolCallId } = event;
      if (typeof name !== "string" || typeof toolCallId !== "string") {
        return;
      }
      try {
        const args = parseToolArgs(event.arguments);
        let result: unknown;
        if (name === "check_availability" && options.availabilityTool) {
          result = await options.availabilityTool.execute(
            { date: asOptionalString(args.date), timezone: asOptionalString(args.timezone) },
            { referenceTime: options.referenceTime },
          );
        } else {
          const isBookingTool = options.booking?.definitions().some((tool) => tool.name === name);
          if (!isBookingTool || !bookingCall || finished) {
            return;
          }
          result = await bookingCall.execute(name, args);
        }
        if (finished) {
          return;
        }
        const messages = functionOutputMessages(toolCallId, result);
        if (finished) {
          return;
        }
        toolRoundTrips += 1;
        for (const message of messages) {
          sendWhileActive(message);
        }
      } catch {
        finish("failed", "Scheduling tool failed");
      }
    };

    const handleMessage = (raw: unknown) => {
      if (finished) {
        return;
      }
      const text = eventText(raw);
      if (!text) {
        return;
      }
      let event: { type?: string; [key: string]: unknown };
      try {
        event = JSON.parse(text) as { type?: string };
      } catch {
        return;
      }
      if (finished || !event || typeof event.type !== "string") {
        return;
      }

      if (event.type.startsWith("response.output_audio_transcript")) {
        bookingCall?.observe(event);
        return;
      }

      switch (event.type) {
        case "session.created":
        case "session.updated": {
          const session = event.session as
            | { model?: unknown; reasoning?: { effort?: unknown } }
            | undefined;
          const reported = session?.model;
          if (reported !== undefined) {
            if (typeof reported === "string") {
              modelReported = reported;
            }
            const resolved = resolveVoiceModel(reported);
            if (!resolved) {
              finish("failed", `Expected model ${REQUIRED_MODEL}, but provider reported a different model`);
              return;
            }
            modelVerified = resolved;
          }
          if (event.type === "session.created") {
            sendWhileActive(
              sessionUpdatePayload(
                options.availabilityTool,
                options.booking,
                options.script,
                maxDurationMs,
                options.referenceTime ?? new Date(),
              ),
            );
            break;
          }
          if (session?.reasoning?.effort === REQUIRED_REASONING_EFFORT) {
            reasoningVerified = REQUIRED_REASONING_EFFORT;
          }
          if (!modelVerified) {
            finish(
              "failed",
              `Expected model ${REQUIRED_MODEL}, but provider did not report a model on session.created or session.updated`,
            );
            return;
          }
          sendWhileActive(JSON.stringify({ type: "response.create" }));
          break;
        }
        case "response.created": {
          responseActive = true;
          break;
        }
        case "response.done":
        case "output_audio_buffer.cleared":
        case "conversation.item.truncated": {
          if (event.type === "response.done") {
            responseActive = false;
          }
          bookingCall?.observe(event);
          if (speakWhenIdle && !responseActive) {
            speakWhenIdle = false;
            sendWhileActive(JSON.stringify({ type: "response.create" }));
          }
          break;
        }
        case "input_audio_buffer.speech_started":
        case "input_audio_buffer.speech_stopped":
        case "input_audio_buffer.committed":
        case "conversation.item.input_audio_transcription.completed":
        case "conversation.item.input_audio_transcription.failed": {
          // Caller speech reaches a tool only on a line that asked for it.
          if (options.script?.inputTranscriptionModel) {
            bookingCall?.observe(event);
          }
          break;
        }
        case "response.function_call_arguments.done": {
          void handleTool(event);
          break;
        }
        case "error": {
          // A notice can race the provider's own answer to the caller. That
          // answer already carries the notice, so the call goes on.
          const code = (event.error as { code?: unknown } | undefined)?.code;
          if (options.script && code === "conversation_already_has_active_response") {
            break;
          }
          finish("failed", "Provider error");
          break;
        }
      }
    };

    try {
      bookingCall = options.booking?.openCall({
        callId: options.callId,
        referenceTime: options.referenceTime,
        ...(options.script
          ? {
              callerNumber: options.callerNumber,
              notify: (text: string, { speak }: { speak: boolean }) => {
                try {
                  sendWhileActive(durationNoticePayload(text));
                  if (speak && responseActive) {
                    speakWhenIdle = true;
                  } else if (speak) {
                    sendWhileActive(JSON.stringify({ type: "response.create" }));
                  }
                } catch (error) {
                  failWebSocket(error);
                }
              },
            }
          : {}),
      });
    } catch {
      finish("failed", COORDINATOR_ERROR_MESSAGE, 0);
      return;
    }

    try {
      socket = options.connectWebSocket(sipRealtimeUrl(options.callId), {
        Authorization: `Bearer ${options.apiKey}`,
      });
    } catch (error) {
      failWebSocket(error, "Failed to connect websocket");
      return;
    }

    try {
      warningTimeout = setTimeout(() => {
        if (finished) {
          return;
        }
        try {
          warningSent = true;
          sendWhileActive(
            durationNoticePayload(
              options.script?.warningNotice ?? `The ${limitLabel} scheduling-call limit approaches. Briefly warn the caller, wrap up the current point, and do not start a new booking confirmation.`,
            ),
          );
          sendWhileActive(JSON.stringify({ type: "response.create" }));
        } catch (error) {
          failWebSocket(error);
        }
      }, Math.max(0, maxDurationMs - warningLeadMs));
      timeout = setTimeout(() => finish("completed", DURATION_LIMIT_REACHED), maxDurationMs);

      socket.on("error", (error) => failWebSocket(error));
      if (finished) {
        return;
      }
      socket.on("close", () => {
        finish("completed");
      });
      if (finished) {
        return;
      }
      socket.on("message", (raw) => {
        try {
          handleMessage(raw);
        } catch (error) {
          failWebSocket(error);
        }
      });
    } catch (error) {
      failWebSocket(error);
    }
  });
}
