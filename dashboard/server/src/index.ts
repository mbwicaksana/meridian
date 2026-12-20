import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { refreshReturns } from './sync-returns.js';

const config = loadConfig();
const app = buildApp({ config });

try {
  await app.listen({ host: config.host, port: config.port });
  const refresh = async () => {
    try { await refreshReturns(config, true); }
    catch { app.log.warn('Could not refresh SOL settlement cache'); }
    setTimeout(refresh, 60_000).unref();
  };
  void refresh();
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
}
