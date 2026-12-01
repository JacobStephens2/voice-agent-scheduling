import { execFile as execFileCallback } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFile = promisify(execFileCallback);

describe("PSTN smoke check", () => {
  it.each([
    { modelVerified: "grok-voice-3.0", reasoningVerified: "high" },
    {
      modelVerified: "grok-voice-think-fast-2.0",
      reasoningVerified: "high",
      failure: "Expected model grok-voice-3.0",
    },
    {
      modelVerified: "grok-voice-3.0",
      reasoningVerified: "none",
      failure: "Expected reasoning high",
    },
  ])("checks $modelVerified with $reasoningVerified reasoning", async ({ modelVerified, reasoningVerified, failure }) => {
    const server = createServer((_, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify([{
        recordedAt: new Date().toISOString(),
        connectionRoute: "direct_sip",
        status: "completed",
        modelVerified,
        reasoningVerified,
        toolRoundTrips: 1,
        callerNumberMasked: "+1***0142",
      }]));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing smoke fixture address");
      const smoke = execFile(process.execPath, ["--experimental-strip-types", "src/smoke.ts"], {
        env: {
          ...process.env,
          SCHEDULER_URL: `http://127.0.0.1:${address.port}`,
          EVIDENCE_TOKEN: "test-smoke-token",
          SMOKE_TIMEOUT_MS: "2000",
        },
        timeout: 4_000,
      });

      if (failure) {
        await expect(smoke).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(failure) });
      } else {
        await expect(smoke).resolves.toMatchObject({ stdout: expect.stringContaining("[smoke:pstn] SUCCESS") });
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });
});
