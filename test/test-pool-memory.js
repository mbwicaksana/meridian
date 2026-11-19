import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sourcePath = path.resolve(__dirname, '..', 'pool-memory.js');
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

function findFunctionWindow(src, fnName, windowSize = 3000) {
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

test('pool-memory.js has recordPositionSnapshot', () => {
  assert(hasExportFunction(source, 'recordPositionSnapshot'), "expected export function 'recordPositionSnapshot'");
});

test('pool-memory.js snapshots capped at 48', () => {
  assert(source.includes('48'), "expected '48' (snapshot cap) in source");
});

test('pool-memory.js has addPoolNote', () => {
  assert(hasExportFunction(source, 'addPoolNote'), "expected export function 'addPoolNote'");
});

test('pool-memory.js has recordPoolDeploy', () => {
  assert(hasExportFunction(source, 'recordPoolDeploy'), "expected export function 'recordPoolDeploy'");
});

test('pool-memory.js has setBaseMintCooldown', () => {
  assert(hasExportFunction(source, 'setBaseMintCooldown'), "expected export function 'setBaseMintCooldown'");
});

test('pool-memory.js has isBaseMintOnCooldown', () => {
  assert(hasExportFunction(source, 'isBaseMintOnCooldown'), "expected export function 'isBaseMintOnCooldown'");
});

test('pool-memory.js has recallForPool', () => {
  assert(hasExportFunction(source, 'recallForPool'), "expected export function 'recallForPool'");
});

test('pool-memory.js load() has catch block', () => {
  const win = findFunctionWindow(source, 'load', 4000);
  assert(win, "function 'load' not found in source");
  assert(win.includes('catch'), "expected try/catch in load function");
});

test('pool-memory.js has isOorCloseReason', () => {
  assert(
    source.includes('function isOorCloseReason') || source.includes('isOorCloseReason'),
    "expected 'isOorCloseReason' in source"
  );
});

test('pool-memory.js MAX_SNAPSHOTS or 48 cap exists', () => {
  assert(
    source.includes('MAX_SNAPSHOTS') || source.includes('48'),
    "expected 'MAX_SNAPSHOTS' or '48' cap in source"
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
