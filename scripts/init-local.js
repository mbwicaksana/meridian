// First install only. Do not replace local configuration or rebuild existing ledgers.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
process.umask(0o077);

function create(file, contents) {
  try {
    fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
    console.log(`Created ${file}`);
  } catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error;
    console.log(`Kept ${file}`);
  }
}

const initial = {
  'state.json': { positions: {}, recentEvents: [], lastUpdated: null },
  'lessons.json': { lessons: [], performance: [], performance_pending: [] },
  'trade-history/index.json': { schema_version: 1, generated_at: new Date().toISOString(), trade_count: 0, trades: [] },
};
const existing = ['base-mint-exposures.json', 'wallet-snapshots.json', 'trade-history/records', 'live-positions.json'];
if (existing.some(file => fs.existsSync(file)) && Object.keys(initial).some(file => !fs.existsSync(file))) {
  console.error('Existing installation with missing runtime files. Restore the original ledgers before starting.');
  process.exit(1);
}

for (const file of ['user-config', 'gmgn-config']) {
  create(`${file}.json`, fs.readFileSync(`${file}.example.json`));
}
create('.env', fs.readFileSync('.env.example'));
for (const dir of ['trade-history', 'logs']) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const [file, data] of Object.entries(initial)) create(file, JSON.stringify(data, null, 2) + '\n');
console.log('Edit .env, then run npm run check:config. The supplied trading profile is LIVE.');
