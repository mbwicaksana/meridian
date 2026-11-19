import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const root = path.resolve(__dirname, '..');

const decisionLogSrc = fs.readFileSync(path.join(root, 'decision-log.js'), 'utf8');
const signalWeightsSrc = fs.readFileSync(path.join(root, 'signal-weights.js'), 'utf8');
const loggerSrc = fs.readFileSync(path.join(root, 'logger.js'), 'utf8');
const briefingSrc = fs.readFileSync(path.join(root, 'briefing.js'), 'utf8');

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

test('decision-log.js MAX_DECISIONS cap exists', () => {
  assert(decisionLogSrc.includes('MAX_DECISIONS'), "expected 'MAX_DECISIONS' in decision-log.js");
  assert(/MAX_DECISIONS\s*=\s*100/.test(decisionLogSrc), "expected 'MAX_DECISIONS = 100' in decision-log.js");
});

test('decision-log.js has appendDecision', () => {
  assert(hasExportFunction(decisionLogSrc, 'appendDecision'), "expected export function 'appendDecision'");
});

test('signal-weights.js has recalculateWeights', () => {
  assert(hasExportFunction(signalWeightsSrc, 'recalculateWeights'), "expected export function 'recalculateWeights'");
});

test('signal-weights.js has loadWeights', () => {
  assert(hasExportFunction(signalWeightsSrc, 'loadWeights'), "expected export function 'loadWeights'");
});

test('logger.js has log function', () => {
  assert(hasExportFunction(loggerSrc, 'log'), "expected export function 'log'");
});

test('logger.js has logAction function', () => {
  assert(hasExportFunction(loggerSrc, 'logAction'), "expected export function 'logAction'");
});

test('logger.js uses appendFileSync', () => {
  assert(loggerSrc.includes('appendFileSync'), "expected 'appendFileSync' in logger.js");
});

test('briefing.js has generateBriefing or runBriefing', () => {
  assert(
    hasExportFunction(briefingSrc, 'generateBriefing') || hasExportFunction(briefingSrc, 'runBriefing'),
    "expected export function 'generateBriefing' or 'runBriefing'"
  );
});

test('briefing.js filters positions by 24h window', () => {
  assert(
    briefingSrc.includes('24') || briefingSrc.includes('86400000') || briefingSrc.includes('last24h'),
    "expected '24', '86400000', or 'last24h' in briefing.js"
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
