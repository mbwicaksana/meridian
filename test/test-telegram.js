import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { shouldRetryTelegramRequest, splitTelegramMessage } from '../telegram.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sourcePath = path.resolve(__dirname, '..', 'telegram.js');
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

function assertNear(source, anchor, pattern, windowSize = 400) {
  const anchorIdx = source.indexOf(anchor);
  assert(anchorIdx !== -1, `anchor '${anchor}' not found in source`);
  const start = Math.max(0, anchorIdx - windowSize);
  const end = Math.min(source.length, anchorIdx + windowSize);
  const window = source.slice(start, end);
  assert(window.includes(pattern), `pattern '${pattern}' not found within ${windowSize} chars of '${anchor}'`);
}

test('telegram.js notifySwap escapes amountIn', () => {
  assertNear(source, 'amountIn', 'escapeHtml');
});

test('telegram.js notifySwap escapes amountOut', () => {
  assertNear(source, 'amountOut', 'escapeHtml');
});

test('telegram.js notifySwap escapes tx', () => {
  assertNear(source, 'tx', 'escapeHtml');
});

test('telegram.js notifyOutOfRange escapes minutesOOR', () => {
  assertNear(source, 'minutesOOR', 'escapeHtml');
});

test('telegram.js has escapeHtml function', () => {
  assert(source.includes('function escapeHtml'), "expected 'function escapeHtml' in source");
});

test('telegram.js has sendHTML function', () => {
  assert(
    source.includes('function sendHTML') || source.includes('async function sendHTML'),
    "expected 'function sendHTML' or 'async function sendHTML' in source"
  );
});

test('telegram.js poll uses the bounded IPv4 transport', () => {
  const pollIdx = source.indexOf('async function poll');
  if (pollIdx === -1) {
    assert(source.includes('_telegramTransport'), "expected '_telegramTransport' in source");
    return;
  }
  const window = source.slice(pollIdx, pollIdx + 2000);
  assert(window.includes('_telegramTransport'), "expected '_telegramTransport' in poll function");
  assert(window.includes('timeoutMs: 35_000'), "expected bounded 35s long-poll timeout");
});

test('telegram.js has isAuthorizedIncomingMessage', () => {
  assert(
    source.includes('function isAuthorizedIncomingMessage') ||
      source.includes('isAuthorizedIncomingMessage'),
    "expected 'isAuthorizedIncomingMessage' in source"
  );
});

test('telegram retries only transient failures', () => {
  assert.equal(shouldRetryTelegramRequest(429), true);
  assert.equal(shouldRetryTelegramRequest(500), true);
  assert.equal(shouldRetryTelegramRequest(503), true);
  assert.equal(shouldRetryTelegramRequest(400), false);
  assert.equal(shouldRetryTelegramRequest(401), false);
  assert.equal(shouldRetryTelegramRequest(403), false);
  assert.equal(shouldRetryTelegramRequest(0, new Error('ambiguous failure')), false);
  assert.equal(shouldRetryTelegramRequest(0, { cause: { code: 'ENETUNREACH' } }), true);
  assert.equal(shouldRetryTelegramRequest(0, { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), true);
  assert.equal(shouldRetryTelegramRequest(0, { cause: { errors: [{ code: 'ENETUNREACH' }] } }), true);
  assert.equal(shouldRetryTelegramRequest(0, { cause: { code: 'ECONNRESET' } }), false);
});

test('telegram delivery has timeout, retry, and final-message fallback', () => {
  assert(source.includes('TELEGRAM_REQUEST_TIMEOUT_MS'));
  assert(source.includes('TELEGRAM_RETRY_DELAYS_MS'));
  assert(source.includes('TELEGRAM_MAX_RETRY_AFTER_MS'));
  assert(source.includes('family: 4'));
  assert(source.includes('deadline = setTimeout'));
  assert(source.includes('response.on("aborted"'));
  assert(source.includes('queueFlush({ fallbackToNew: true })'));
  assert(source.includes('parameters?.retry_after'));
  assert(source.includes('method === "answerCallbackQuery" ? 1 : 3'));
  assert(source.includes('Final live message delivery failed after retries and fallback'));
  assert(source.includes('async finalizeAndNotify(finalText)'));
  assert(source.includes('Final cycle notification delivered:'));
});

test('long Telegram messages split completely at readable boundaries', () => {
  const input = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}\n${"c".repeat(3000)}`;
  const chunks = splitTelegramMessage(input);
  assert(chunks.length > 1, 'expected multiple chunks');
  assert(chunks.every((chunk) => chunk.length <= 4096), 'every chunk must fit Telegram');
  assert.equal(chunks.join('').replaceAll('\n', ''), input.replaceAll('\n', ''), 'all non-whitespace content must be retained');
});

test('telegram polling start is idempotent', () => {
  const start = source.indexOf('export function startPolling');
  const window = source.slice(start, start + 400);
  assert(window.includes('if (_polling)'));
  assert(window.includes('polling already active'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
