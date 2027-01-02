import http from "node:http";
import { createCallLifecycleManager, type CallLifecycleManager } from "../lifecycle.js";
import {
  evidenceAuthorized,
  headerValue,
  json,
  PayloadTooLargeError,
  readBody,
  refuseOversizedBody,
} from "../server.js";
import type { CallScript, ConnectWebSocket } from "../session.js";
import type { TripPlanner } from "./planner.js";
import { createTripCalls } from "./trip-calls.js";
import { createTripRecords } from "./trip-records.js";

/** xAI returns the caller's words only when this model is named on the session. */
const INPUT_TRANSCRIPTION_MODEL = "grok-transcribe";

export interface TripServerConfig {
  readonly port: number;
  readonly webhookSecret: string;
  readonly apiKey: string;
  /** Opens /trips, /evidence and /maintenance. */
  readonly staffToken: string;
  readonly planner: TripPlanner;
  /** Who may call. The trip line has no public mode. */
  readonly allowedCallerNumbers: readonly string[];
  readonly dataDir: string;
  readonly maxCallDurationMs: number;
  readonly warningLeadMs: number;
  readonly monthlyTargetMicroUsd?: number;
  readonly connectWebSocket?: ConnectWebSocket;
  readonly hangupCall?: (callId: string) => Promise<void>;
  readonly referenceTime?: Date;
}

export interface TripServer {
  readonly server: http.Server;
  readonly lifecycleManager: CallLifecycleManager;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function tripCallScript(planner: TripPlanner): CallScript {
  return {
    inputTranscriptionModel: INPUT_TRANSCRIPTION_MODEL,
    instructions: ({ now, maxDurationMs }) =>
      planner.instructions({ now, maxMinutes: Math.round(maxDurationMs / 60_000) }),
    warningNotice:
      "This call ends soon. Tell the caller briefly. If the plan is not saved, get their name and number so a person can call back.",
    limitNotice: "The call limit is reached. Say goodbye politely and do not save anything more.",
  };
}

export function createTripServer(config: TripServerConfig): TripServer {
  if (config.allowedCallerNumbers.length === 0) {
    throw new Error("The trip line needs at least one allowed caller number.");
  }
  const records = createTripRecords({ dataDir: config.dataDir });
  const lifecycleManager = createCallLifecycleManager({
    webhookSecret: config.webhookSecret,
    apiKey: config.apiKey,
    booking: createTripCalls({ planner: config.planner, records }),
    script: tripCallScript(config.planner),
    maxConcurrentCalls: 1,
    allowedCallerNumbers: config.allowedCallerNumbers,
    maxCallDurationMs: config.maxCallDurationMs,
    warningLeadMs: config.warningLeadMs,
    monthlyTargetMicroUsd: config.monthlyTargetMicroUsd,
    dataDir: config.dataDir,
    connectWebSocket: config.connectWebSocket,
    hangupCall: config.hangupCall,
    referenceTime: config.referenceTime,
  });

  const staffRoutes: Readonly<Record<string, () => unknown>> = {
    "GET /trips": () => records.list(),
    "GET /evidence": () => lifecycleManager.listEvidence(),
    "POST /maintenance/pause": () => lifecycleManager.pauseAdmissions(),
    "POST /maintenance/resume": () => lifecycleManager.resumeAdmissions(),
  };

  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const route = `${req.method} ${path}`;
    if (route === "GET /health") {
      const admissions = lifecycleManager.admissionsStatus();
      json(res, 200, {
        status: "healthy",
        line: "trip",
        activeCalls: lifecycleManager.activeCallCount(),
        admissionsPaused: admissions.paused,
        ...(admissions.reason ? { pauseReason: admissions.reason } : {}),
      });
      return;
    }
    const staffRoute = staffRoutes[route];
    if (staffRoute) {
      if (!evidenceAuthorized(req, config.staffToken)) {
        json(res, 401, { error: "unauthorized" });
        return;
      }
      try {
        res.setHeader("cache-control", "no-store");
        json(res, 200, staffRoute());
      } catch {
        json(res, 500, { error: "internal_server_error" });
      }
      return;
    }
    if (route === "POST /xai/sip-webhook") {
      void readBody(req)
        .then(async (rawBody) => {
          const result = await lifecycleManager.handleWebhook({
            id: headerValue(req.headers["webhook-id"]),
            timestamp: headerValue(req.headers["webhook-timestamp"]),
            signature: headerValue(req.headers["webhook-signature"]),
            rawBody,
          });
          res.writeHead(result.statusCode, { "content-type": "application/json" });
          res.end(result.body);
        })
        .catch((error: unknown) => {
          if (error instanceof PayloadTooLargeError) {
            const body = JSON.stringify({ error: "payload_too_large" });
            refuseOversizedBody(req, res, 413, { "content-type": "application/json" }, body);
          } else if (!res.headersSent) {
            json(res, 500, { error: "internal_server_error" });
          }
        });
      return;
    }
    json(res, 404, { error: "not_found" });
  });

  return {
    server,
    lifecycleManager,
    start: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, "127.0.0.1", () => resolve());
      }),
    stop: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
