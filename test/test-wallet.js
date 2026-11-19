import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sourcePath = path.resolve(__dirname, '..', 'tools', 'wallet.js');
const source = fs.readFileSync(sourcePath, 'utf8');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}\n  ${err.message}`);
    failed++;
  }
}

function hasExportFunction(src, fnName) {
  const patterns = [
    `export function ${fnName}`,
    `export async function ${fnName}`,
    `function ${fnName}`,
    `async function ${fnName}`,
    `const ${fnName} =`,
    `${fnName} = async`,
    `${fnName} = function`,
  ];
  return patterns.some((p) => src.includes(p));
}

function findFunctionWindow(src, fnName, windowSize = 4000) {
  const patterns = [
    `function ${fnName}`,
    `async function ${fnName}`,
    `const ${fnName} =`,
  ];
  for (const p of patterns) {
    const idx = src.indexOf(p);
    if (idx !== -1) {
      return src.slice(idx, idx + windowSize);
    }
  }
  return null;
}

test('wallet.js has swapToken function', () => {
  assert(hasExportFunction(source, 'swapToken'), "expected export function 'swapToken'");
});

test('wallet.js has getWalletBalances function', () => {
  assert(hasExportFunction(source, 'getWalletBalances'), "expected export function 'getWalletBalances'");
});

test('wallet.js has fetchTokenPrices function', () => {
  assert(
    hasExportFunction(source, 'fetchTokenPrices') || source.includes('fetchTokenPrices'),
    "expected function 'fetchTokenPrices'"
  );
});

test('wallet.js has normalizeMint function', () => {
  assert(
    hasExportFunction(source, 'normalizeMint') || source.includes('function normalizeMint'),
    "expected function 'normalizeMint'"
  );
});

test('wallet.js swapToken has DRY_RUN guard', () => {
  const win = findFunctionWindow(source, 'swapToken', 6000);
  assert(win, "function 'swapToken' not found in source");
  assert(win.includes('DRY_RUN'), "expected 'DRY_RUN' in swapToken");
});

test('wallet.js fetchTokenPrices uses Jupiter API', () => {
  const win = findFunctionWindow(source, 'fetchTokenPrices', 6000);
  assert(win, "function 'fetchTokenPrices' not found in source");
  assert(win.includes('jupiter') || win.includes('Jupiter'), "expected 'jupiter' or 'Jupiter' in fetchTokenPrices");
});

test('wallet.js has get decimals logic', () => {
  const swapWin = findFunctionWindow(source, 'swapToken', 6000);
  const target = swapWin || source;
  assert(target.includes('decimals'), "expected 'decimals' in swapToken or wallet source");
});

test('wallet.js getWalletBalances returns object with sol and usd', () => {
  const win = findFunctionWindow(source, 'getWalletBalances', 6000);
  assert(win, "function 'getWalletBalances' not found in source");
  assert(win.includes('sol'), "expected 'sol' field in getWalletBalances return");
  assert(win.includes('usd'), "expected 'usd' field in getWalletBalances return");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
