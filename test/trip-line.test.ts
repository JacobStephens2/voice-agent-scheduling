import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tripLineSettings } from "../src/trip/config.js";
import { loadTripPlanner } from "../src/trip/planner.js";
import { createTripCalls } from "../src/trip/trip-calls.js";
import { createTripRecords, TRIP_RECORDS_FILE } from "../src/trip/trip-records.js";
import { createTripServer, type TripServer } from "../src/trip/trip-server.js";
import { FakeRealtimeSocket } from "./fake-socket.js";
import { incomingCallPayload, REQUIRED_MODEL, signedHeaders, WEBHOOK_SECRET } from "./helpers.js";
import { fakeTripPlanner } from "./trip-fakes.js";

const READBACK = "Your trip is May twelfth for 42 students at one thousand twenty dollars a student. Shall I save this plan?";

function openCall(options: { callerNumber?: string } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "trip-line-"));
  const records = createTripRecords({ dataDir });
  const notices: Array<{ text: string; speak: boolean }> = [];
  const call = createTripCalls({ planner: fakeTripPlanner(), records, transcriptWaitMs: 30 }).openCall({
    callId: "call-1",
    callerNumber: options.callerNumber ?? "+16105550142",
    notify: (text, { speak }) => notices.push({ text, speak }),
  });
  let id = 0;
  return {
    call,
    records,
    dataDir,
    notices,
    agentSays(speech: string, extra: { status?: string; tool?: boolean } = {}) {
      id += 1;
      call.observe({ type: "response.output_audio_transcript.delta", response_id: `r${id}`, delta: speech });
      call.observe({
        type: "response.done",
        response: {
          id: `r${id}`,
          status: extra.status ?? "completed",
          output: [
            { type: "message", id: `m${id}`, content: [{ type: "output_audio", transcript: speech }] },
            ...(extra.tool ? [{ type: "function_call" }] : []),
          ],
        },
      });
      return { responseId: `r${id}`, itemId: `m${id}` };
    },
    callerSays(words: string, options: { late?: number } = {}) {
      id += 1;
      const itemId = `u${id}`;
      const finish = () =>
        call.observe({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript: words });
      call.observe({ type: "input_audio_buffer.committed", item_id: itemId });
      if (options.late) setTimeout(finish, options.late);
      else finish();
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("trip calls", () => {
  it("saves a plan after the full read-back, the caller's own yes and a contact", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42 });
    expect(await line.call.execute("read_back", {})).toMatchObject({ say_word_for_word: expect.stringContaining("$1020") });
    line.agentSays(READBACK);
    line.callerSays("Yes, save it.");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "need_contact" });
    expect(line.records.list()).toEqual([]);
    await line.call.execute("update_trip", { use_calling_number: true });
    expect(line.records.list()).toMatchObject([
      { callId: "call-1", kind: "plan", contact: "+16105550142", yesChecked: true, changedAfterYes: false },
    ]);
    expect(statSync(join(line.dataDir, TRIP_RECORDS_FILE)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(line.dataDir, TRIP_RECORDS_FILE), "utf8")).not.toContain("save it");
  });

  it("does not count a read-back with a wrong price, and corrects it aloud", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42 });
    line.agentSays(READBACK.replace("one thousand twenty", "nine hundred"));
    expect(line.notices).toEqual([{ text: expect.stringContaining("the estimate is $1020"), speak: true }]);
    line.callerSays("Yes");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "say_readback_first" });
  });

  it("does not ask for a second response when the agent is also running a tool", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42 });
    line.agentSays("It is $99 a student.", { tool: true });
    expect(line.notices).toMatchObject([{ speak: false }]);
  });

  it("lets the agent repeat a budget before there is a price, and stops a false booking claim", async () => {
    const line = openCall();
    line.callerSays("We have about 900 dollars each.");
    line.agentSays("So about $900 each. How many students?");
    expect(line.notices).toEqual([]);
    line.agentSays("Nothing is booked yet.");
    expect(line.notices).toEqual([]);
    line.agentSays("Great, your trip is booked.");
    expect(line.notices).toMatchObject([{ text: expect.stringContaining("nothing is saved") }]);
  });

  it("waits for words that arrive after the model asks to save", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.agentSays(READBACK);
    line.callerSays("Yes, but make it 50", { late: 10 });
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "unclear" });
  });

  it("asks again when the provider returns no words, then marks the yes as unchecked", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.agentSays(READBACK);
    line.callerSays("");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "caller_not_heard" });
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "caller_not_heard" });
    line.agentSays("Sorry, shall I save this plan?");
    line.callerSays("");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ saved: true });
    expect(line.records.list()).toMatchObject([{ yesChecked: false }]);
  });

  async function readBackTo(line: ReturnType<typeof openCall>) {
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    return line.agentSays(READBACK);
  }

  it("never saves on silence or a no, however often the model asks to", async () => {
    for (const words of [undefined, "No, do not save that."]) {
      const line = openCall();
      await readBackTo(line);
      if (words) line.callerSays(words);
      line.agentSays("Okay, one moment.");
      await line.call.execute("confirm_plan", {});
      await Promise.all([line.call.execute("confirm_plan", {}), line.call.execute("confirm_plan", {})]);
      expect(line.records.list()).toEqual([]);
    }
  });

  it("does not save on the first half of an answer", async () => {
    const line = openCall();
    await readBackTo(line);
    line.callerSays("Yes,");
    line.callerSays("but make it 50.", { late: 60 });
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "caller_not_heard" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ saved: false });
  });

  it("does not use a yes from before the read-back", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.callerSays("Yes");
    line.callerSays("", { late: 10 });
    const early = line.call.execute("confirm_plan", {});
    line.agentSays(READBACK, { tool: true });
    expect(await early).toMatchObject({ saved: false });
  });

  it("does not take a yes to another question as a yes to the plan", async () => {
    const line = openCall();
    await readBackTo(line);
    line.callerSays("Is lunch included?");
    line.agentSays("It is not. Would you like me to look at cheaper dates?");
    line.callerSays("Yes");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ saved: false });
    line.agentSays("Shall I save the plan as I read it?");
    line.callerSays("Yes");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ saved: true });
  });

  it("keeps a yes that the agent acknowledged before saving", async () => {
    const line = openCall();
    await readBackTo(line);
    line.callerSays("Yes, save it. I am Pat.");
    line.agentSays("Great!");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ saved: true });
  });

  it("does not relabel an unchecked yes as checked", async () => {
    const line = openCall({ callerNumber: "+16105550142" });
    await line.call.execute("update_trip", { students: 42 });
    line.agentSays(READBACK);
    line.callerSays("");
    await line.call.execute("confirm_plan", {});
    line.agentSays("Shall I save this plan?");
    line.callerSays("");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "need_contact" });
    line.callerSays("Pat Smith");
    await line.call.execute("confirm_plan", {});
    await line.call.execute("update_trip", { use_calling_number: true });
    expect(line.records.list()).toMatchObject([{ yesChecked: false }]);
  });

  it("withdraws a read-back that also states a wrong price", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.agentSays(`It is $900 a student. ${READBACK}`);
    line.callerSays("Yes");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "say_readback_first" });
  });

  it("counts a cut that arrives before the read-back is reported finished", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.call.observe({ type: "output_audio_buffer.cleared", response_id: "r1" });
    line.agentSays(READBACK);
    line.callerSays("Yes");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "say_readback_first" });
  });

  it("prefers the provider's played time to its own clock", async () => {
    vi.useFakeTimers();
    const line = openCall();
    const { responseId, itemId } = await readBackTo(line);
    vi.advanceTimersByTime(30_000);
    line.call.observe({ type: "output_audio_buffer.cleared", response_id: responseId });
    line.call.observe({ type: "conversation.item.truncated", item_id: itemId, audio_end_ms: 1_500 });
    line.callerSays("Yes");
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ reason: "say_readback_first" });
  });

  it("does not ask the agent to speak over a caller who cut in", () => {
    const line = openCall();
    line.agentSays("It is $99 a student.", { status: "cancelled" });
    expect(line.notices).toMatchObject([{ speak: false }]);
  });

  it("corrects every false booking claim but leaves ordinary sentences alone", async () => {
    const line = openCall();
    await readBackTo(line);
    for (const fine of [
      "Nothing is booked yet.",
      "Have you already booked flights?",
      "That hotel is booked up in May.",
      "You have saved 40 minutes.",
      "Once it is saved, a person calls you.",
    ]) {
      line.agentSays(fine);
      expect(line.notices, fine).toEqual([]);
    }
    for (const wrong of ["You're booked!", "I saved your plan.", "You have been successfully booked.", "We reserved it."]) {
      line.notices.length = 0;
      line.agentSays(wrong);
      expect(line.notices, wrong).toHaveLength(1);
    }
    expect(line.notices).toMatchObject([{ speak: false }]);
  });

  it("lets the agent repeat the caller's budget beside a real price", async () => {
    const line = openCall();
    line.callerSays("Our budget is 900 dollars.");
    await line.call.execute("update_trip", { students: 42 });
    line.agentSays("It is $1,020 a student, which is over your $900 budget.");
    expect(line.notices).toEqual([]);
    line.agentSays("We can do it for $900.");
    expect(line.notices).toHaveLength(1);
  });

  it("does not save when the caller hangs up without an answer", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.agentSays(READBACK);
    await line.call.execute("confirm_plan", {});
    const second = line.call.execute("confirm_plan", {});
    line.call.close();
    await second;
    expect(line.records.list()).toMatchObject([]);
  });

  it("needs a new read-back when the caller talks over it, but not when they answer at its end", async () => {
    vi.useFakeTimers();
    for (const [playedMs, reason] of [[2_000, "say_readback_first"], [9_000, undefined]] as const) {
      const line = openCall();
      await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
      const { itemId } = line.agentSays(READBACK);
      line.callerSays("Yes");
      line.call.observe({ type: "conversation.item.truncated", item_id: itemId, audio_end_ms: playedMs });
      expect(((await line.call.execute("confirm_plan", {})) as { reason?: string }).reason).toBe(reason);
    }
  });

  it("keeps words the caller began while the agent was speaking", async () => {
    vi.useFakeTimers();
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.agentSays(READBACK);
    line.call.observe({ type: "response.output_audio_transcript.delta", response_id: "r-next", delta: "Shall" });
    vi.advanceTimersByTime(100);
    line.callerSays("Yes");
    line.call.observe({ type: "response.done", response: { id: "r-next", status: "cancelled", output: [] } });
    expect(await line.call.execute("confirm_plan", {})).toMatchObject({ saved: true });
  });

  it("marks a saved plan that the caller then changed", async () => {
    const line = openCall();
    await line.call.execute("update_trip", { students: 42, caller_phone: "1" });
    line.agentSays(READBACK);
    line.callerSays("Yes");
    await line.call.execute("confirm_plan", {});
    await line.call.execute("update_trip", { students: 50 });
    expect(line.records.list()).toMatchObject([{ changedAfterYes: true }]);
  });
});

describe("trip line settings", () => {
  const on = {
    TRIP_LINE_ENABLED: "true",
    TRIP_XAI_WEBHOOK_SECRET: "a",
    TRIP_XAI_API_KEY: "b",
    TRIP_STAFF_TOKEN: "c",
    TRIP_PLANNER_MODULE: "/planner.mjs",
    TRIP_ALLOWED_CALLER_NUMBERS: "+16105550142",
    TRIP_DATA_DIR: "/data",
  };

  it("stays off unless it is switched on with its own settings", () => {
    expect(tripLineSettings({})).toBeUndefined();
    expect(tripLineSettings({ ...on, TRIP_LINE_ENABLED: "1" })).toBeUndefined();
    expect(tripLineSettings(on)).toMatchObject({ port: 3532, maxCallDurationMs: 900_000 });
    for (const name of Object.keys(on).filter((key) => key !== "TRIP_LINE_ENABLED")) {
      expect(() => tripLineSettings({ ...on, [name]: " " }), name).toThrow(name);
    }
    expect(() => tripLineSettings({ ...on, TRIP_ALLOWED_CALLER_NUMBERS: " , " })).not.toThrow();
    expect(() => tripLineSettings({ ...on, TRIP_CALL_WARNING_MS: "900000" })).toThrow("shorter");
  });

  it("refuses a file that is not a planner", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "trip-planner-")), "planner.mjs");
    writeFileSync(path, "export default { tools: [] };\n");
    await expect(loadTripPlanner(path)).rejects.toThrow("TRIP_PLANNER_MODULE");
  });
});

describe("trip server", () => {
  let app: TripServer | undefined;
  afterEach(async () => {
    await app?.stop();
    app = undefined;
  });

  function start(sockets: FakeRealtimeSocket[], allowedCallerNumbers = ["+16105550142"]) {
    return createTripServer({
      port: 0,
      webhookSecret: WEBHOOK_SECRET,
      apiKey: "test-key",
      staffToken: "staff",
      planner: fakeTripPlanner(),
      allowedCallerNumbers,
      dataDir: mkdtempSync(join(tmpdir(), "trip-server-")),
      maxCallDurationMs: 900_000,
      warningLeadMs: 90_000,
      connectWebSocket: (url, headers) => {
        const socket = new FakeRealtimeSocket(url, headers);
        sockets.push(socket);
        return socket;
      },
      hangupCall: async () => {},
    });
  }

  it("refuses to run without a caller allowlist", () => {
    expect(() => start([], [])).toThrow("allowed caller");
  });

  it("carries a whole call from the webhook to the staff list", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    app = start(sockets);
    await app.start();
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const ring = (callId: string, callerNumber: string) => {
      const signed = signedHeaders(incomingCallPayload({ callId, callerNumber }), { webhookId: `msg-${callId}` });
      return fetch(`${base}/xai/sip-webhook`, {
        method: "POST",
        headers: {
          "webhook-id": signed.id,
          "webhook-timestamp": signed.timestamp,
          "webhook-signature": signed.signature,
        },
        body: signed.rawBody,
      });
    };
    expect((await ring("stranger", "+12125550100")).status).toBe(403);
    expect((await ring("teacher", "+16105550142")).status).toBe(200);
    const socket = sockets[0]!;
    socket.receive({ type: "session.created", session: { model: REQUIRED_MODEL } });
    const session = socket.messageOfType("session.update")?.session as Record<string, any>;
    expect(session.instructions).toBe("You plan trips. Calls end after 15 minutes.");
    expect(session.tools.map((tool: { name: string }) => tool.name)).toEqual(["update_trip", "read_back", "confirm_plan"]);
    expect(session.audio).toEqual({ input: { transcription: { model: "grok-transcribe" } } });
    socket.receive({ type: "session.updated", session: { model: REQUIRED_MODEL } });

    const useTool = async (name: string, args: unknown = {}) => {
      const before = socket.sent.length;
      socket.receive({ type: "response.function_call_arguments.done", name, call_id: `t${before}`, arguments: JSON.stringify(args) });
      await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(before));
      return JSON.parse((socket.sent[before] as { item: { output: string } }).item.output) as Record<string, unknown>;
    };
    await useTool("update_trip", { students: 42, use_calling_number: true });
    socket.receive({
      type: "response.done",
      response: { id: "r1", status: "completed", output: [{ type: "message", id: "m1", content: [{ transcript: READBACK }] }] },
    });
    socket.receive({ type: "input_audio_buffer.committed", item_id: "u1" });
    socket.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Yes please" });
    expect(await useTool("confirm_plan")).toEqual({ saved: true });

    // The agent misspeaks while the provider is already answering the caller.
    const responses = () => socket.sent.filter((message) => (message as { type: string }).type === "response.create").length;
    const before = responses();
    socket.receive({ type: "response.created" });
    socket.receive({
      type: "response.done",
      response: { id: "r2", status: "completed", output: [{ type: "message", id: "m2", content: [{ transcript: "It is $5 a student." }] }] },
    });
    expect(responses()).toBe(before + 1);
    socket.receive({ type: "error", error: { code: "conversation_already_has_active_response" } });
    expect(socket.sent.at(-1)).toMatchObject({ type: "response.create" });

    expect((await fetch(`${base}/trips`)).status).toBe(401);
    const trips = await fetch(`${base}/trips`, { headers: { authorization: "Bearer staff" } });
    expect(await trips.json()).toMatchObject([{ callId: "teacher", kind: "plan", contact: "+16105550142" }]);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ line: "trip", activeCalls: 1 });
    socket.close();
    await vi.waitFor(async () =>
      expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ activeCalls: 0 }),
    );
  });
});
