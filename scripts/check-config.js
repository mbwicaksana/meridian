// Offline preflight: no RPC, wallet writes, PM2 connection or credential output.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { isValidDeploySizingMode } from '../deploy-sizing.js';
import { ageBasedTrailingSettings } from '../trailing-tiers.js';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
function check(condition, message) {
  if (!condition) {
    console.error(message);
    process.exitCode = 1;
  }
}

function read(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* A parser error can include part of a secret. */ }
  console.error(`Missing or invalid ${file}. For a new installation run npm run init:local.`);
  process.exit(1);
}

if (!fs.existsSync('.env')) {
  console.error('Missing .env. For a new installation run npm run init:local.');
  process.exit(1);
}
await import('../envcrypt.js');
const user = read(process.env.MERIDIAN_USER_CONFIG_PATH || 'user-config.json');
read(process.env.MERIDIAN_GMGN_CONFIG_PATH || 'gmgn-config.json');
const { config, validateStopLossConfig, validateStagnationConfig } = await import('../config.js');
const { risk, screening, gmgn, management } = config;
check(!screening.entryPolicyInvalid, 'Invalid screening policy. Check the entry guards and sizing settings.');
check(isValidDeploySizingMode(risk.activePositionTierSizingEnabled, risk.maxPositions), 'Invalid sizing mode or maxPositions.');
check(validateStopLossConfig(user).valid, 'Set stopLossPct and emergencyPriceDropPct to the same number.');
if (user.stagnationExitEnabled) check(validateStagnationConfig(user).valid, 'Invalid stagnation settings.');
ageBasedTrailingSettings(user.ageBasedTrailing, management.trailingTriggerPct, user.stagnationExitEnabled ? user.stagnationPeakPct : null);
check(['true', 'false'].includes(process.env.DRY_RUN), 'Set DRY_RUN=true or DRY_RUN=false in .env.');
check((process.env.DRY_RUN === 'true') === (user.dryRun === true), 'Match DRY_RUN in .env with the dryRun boolean in user-config.json.');
try {
  Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY || ''));
} catch {
  check(false, 'WALLET_PRIVATE_KEY must encode a valid 64-byte Solana keypair in Base58.');
}
for (const key of ['RPC_URL', 'RPC_URL_FALLBACK', 'PNL_RPC_URL']) {
  const url = process.env[key];
  if (!url && key !== 'RPC_URL') continue;
  check(!!url && URL.canParse(url) && /^https?:$/.test(new URL(url).protocol), `Set a valid HTTP(S) ${key}.`);
}
if (screening.source === 'gmgn') check(!!gmgn.apiKey, 'Set GMGN_API_KEY for GMGN screening.');
if (!process.exitCode) {
  console.log(`Configuration OK · ${process.env.DRY_RUN === 'true' ? 'DRY RUN' : 'LIVE'} · ${screening.source} · ${risk.maxPositions} slots · ${risk.maxDeployAmount} SOL cap`);
}
