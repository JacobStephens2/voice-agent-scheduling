import { tripLineSettings } from "./trip/config.js";
import { loadTripPlanner } from "./trip/planner.js";
import { createTripServer } from "./trip/trip-server.js";

const settings = tripLineSettings(process.env);
if (!settings) {
  process.stdout.write("[trip-line] TRIP_LINE_ENABLED is not true; the trip line stays off.\n");
} else {
  const app = createTripServer({ ...settings, planner: await loadTripPlanner(settings.plannerModule) });
  await app.start();
  process.stdout.write(`[trip-line] listening on 127.0.0.1:${settings.port}\n`);
  const shutdown = () => void app.stop().then(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
