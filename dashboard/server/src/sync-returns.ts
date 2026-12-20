import { pathToFileURL } from 'node:url';
import { loadConfig, type ServerConfig } from './config.js';
import { openReturns, returnsPath, syncPaths, syncSettlements } from './returns.js';

export async function refreshReturns(config: ServerConfig, recentOnly: boolean) {
  const db = openReturns(returnsPath(config.databasePath));
  try {
    const settlements = await syncSettlements(config.meridianRoot, db, recentOnly ? 10 : Infinity, recentOnly);
    const paths = await syncPaths(config.meridianRoot, db, recentOnly);
    return {settlements,paths};
  } finally { db.close(); }
}

// Run manually for an initial import or to retry older gaps after an outage.
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(await refreshReturns(loadConfig(),false));
}
