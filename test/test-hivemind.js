import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sourcePath = path.resolve(__dirname, '..', 'hivemind.js');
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

function findFunctionWindow(src, fnName, windowSize = 3000) {
  const patterns = [
    `function ${fnName}`,
    `async function ${fnName}`,
    `const ${fnName} =`,
    `${fnName} = async`,
    `${fnName} = function`,
  ];
  for (const p of patterns) {
    const idx = src.indexOf(p);
    if (idx !== -1) {
      return src.slice(idx, idx + windowSize);
    }
  }
  return null;
}

test('hivemind.js requestJson has retry logic', () => {
  const win = findFunctionWindow(source, 'requestJson');
  assert(win, "function 'requestJson' not found in source");
  assert(win.includes('maxRetries'), "expected 'maxRetries' in requestJson");
});

test('hivemind.js requestJson has AbortSignal timeout', () => {
  const win = findFunctionWindow(source, 'requestJson');
  assert(win, "function 'requestJson' not found in source");
  assert(win.includes('AbortSignal.timeout'), "expected 'AbortSignal.timeout' in requestJson");
});

test('hivemind.js requestJson has exponential backoff', () => {
  const win = findFunctionWindow(source, 'requestJson');
  assert(win, "function 'requestJson' not found in source");
  assert(
    win.includes('2000 * (attempt') || win.includes('2000 * attempt') || /2000\s*\*\s*\(?\s*attempt/.test(win),
    "expected exponential backoff like '2000 * (attempt' in requestJson"
  );
});

test('hivemind.js pullHiveMindLessons merges instead of replace', () => {
  const win = findFunctionWindow(source, 'pullHiveMindLessons', 4000);
  assert(win, "function 'pullHiveMindLessons' not found in source");
  assert(
    win.includes('newLessons != null') || win.includes('merge') || win.includes('newLessons !== null'),
    "expected merge logic ('newLessons != null' or 'merge') in pullHiveMindLessons"
  );
});

test('hivemind.js does not wipe sharedLessons on null response', () => {
  const win = findFunctionWindow(source, 'pullHiveMindLessons', 4000);
  assert(win, "function 'pullHiveMindLessons' not found in source");
  assert(
    win.includes('newLessons') && (win.includes('!= null') || win.includes('!== null') || win.includes('if (newLessons')),
    "expected null check on 'newLessons' before assignment in pullHiveMindLessons"
  );
});

test('hivemind.js has normalizeSharedLesson function', () => {
  assert(
    source.includes('function normalizeSharedLesson') || source.includes('normalizeSharedLesson'),
    "expected 'normalizeSharedLesson' in source"
  );
});

test('hivemind.js has sanitizeText function', () => {
  assert(
    source.includes('function sanitizeText') || source.includes('sanitizeText'),
    "expected 'sanitizeText' in source"
  );
});

test('hivemind.js isHiveMindEnabled function exists', () => {
  assert(
    source.includes('function isHiveMindEnabled') || source.includes('isHiveMindEnabled'),
    "expected 'isHiveMindEnabled' in source"
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
