import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sourcePath = path.resolve(__dirname, '..', 'token-blacklist.js');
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

test('token-blacklist.js has addToBlacklist', () => {
  assert(hasExportFunction(source, 'addToBlacklist'), "expected export function 'addToBlacklist'");
});

test('token-blacklist.js has isBlacklisted', () => {
  assert(hasExportFunction(source, 'isBlacklisted'), "expected export function 'isBlacklisted'");
});

test('token-blacklist.js has removeFromBlacklist', () => {
  assert(hasExportFunction(source, 'removeFromBlacklist'), "expected export function 'removeFromBlacklist'");
});

test('token-blacklist.js load() has catch block', () => {
  const win = findFunctionWindow(source, 'load', 4000);
  assert(win, "function 'load' not found in source");
  assert(win.includes('catch'), "expected try/catch in load function");
});

test('token-blacklist.js save() uses writeFileSync', () => {
  const win = findFunctionWindow(source, 'save', 4000);
  assert(win, "function 'save' not found in source");
  assert(win.includes('writeFileSync'), "expected 'writeFileSync' in save function");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
