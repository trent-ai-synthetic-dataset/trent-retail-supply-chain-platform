import { loadConfig } from "./config.ts";
import { DirectusClient } from "./directus.ts";
import { OfbizClient } from "./ofbiz.ts";
import { buildServer, type SyncState } from "./server.ts";
import { StockSync, type SyncSummary } from "./sync.ts";

const config = loadConfig();

const ofbiz = new OfbizClient({
  baseUrl: config.ofbiz.baseUrl,
  username: config.ofbiz.username,
  password: config.ofbiz.password,
  pageSize: config.ofbiz.pageSize,
  rejectUnauthorized: config.ofbiz.rejectUnauthorized,
});
const directus = new DirectusClient({
  url: config.directus.url,
  token: config.directus.token,
  batchSize: config.directus.batchSize,
});

const syncState: SyncState = {
  running: false,
  last: undefined,
  lastError: undefined,
  runNow: () => runSync(),
};

const app = buildServer({ config, directus, syncState });
const sync = new StockSync(ofbiz, directus, app.log);

async function runSync(): Promise<SyncSummary> {
  syncState.running = true;
  try {
    const summary = await sync.run();
    syncState.last = summary;
    syncState.lastError = undefined;
    return summary;
  } catch (error) {
    syncState.lastError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    syncState.running = false;
  }
}

function scheduledRun(): void {
  if (syncState.running) {
    app.log.warn("previous sync still running, skipping this tick");
    return;
  }
  runSync().catch((error) => app.log.error({ err: error }, "scheduled sync failed"));
}

const timer = setInterval(scheduledRun, config.sync.intervalMinutes * 60_000);

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "shutting down");
  clearInterval(timer);
  await app.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: config.port, host: "0.0.0.0" });
app.log.info({ environment: config.environment, intervalMinutes: config.sync.intervalMinutes }, "stock-sync started");
if (config.sync.runOnStart) {
  scheduledRun();
}
