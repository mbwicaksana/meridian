import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-telegram-delivery-"));
const config = JSON.parse(fs.readFileSync(path.join(root, "user-config.json"), "utf8"));
config.telegramChatId = "12345";
fs.writeFileSync(path.join(tempDir, "user-config.json"), JSON.stringify(config));
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(tempDir, "user-config.json");
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "12345";

const {
  createLiveMessage,
  sendMessage,
  setTelegramTransportForTests,
  telegramHttpsRequest,
} = await import("../telegram.js");

try {
  let requestOptions;
  let writtenBody = "";
  const requestFactory = (_url, options, onResponse) => {
    requestOptions = options;
    const request = new EventEmitter();
    request.write = (body) => { writtenBody += body; };
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      onResponse(response);
      response.emit("data", Buffer.from('{"ok":true}'));
      response.emit("end");
    };
    request.destroy = (error) => request.emit("error", error);
    return request;
  };
  const transportResult = await telegramHttpsRequest("https://api.telegram.org/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"test":true}',
    timeoutMs: 100,
  }, requestFactory);
  assert.equal(requestOptions.family, 4);
  assert.equal(requestOptions.method, "POST");
  assert.equal(writtenBody, '{"test":true}');
  assert.equal((await transportResult.json()).ok, true);

  const hangingFactory = () => {
    const request = new EventEmitter();
    request.write = () => {};
    request.end = () => {};
    request.destroy = () => {};
    return request;
  };
  const timeoutStartedAt = Date.now();
  await assert.rejects(
    telegramHttpsRequest("https://api.telegram.org/hang", { timeoutMs: 5 }, hangingFactory),
    /timed out/,
  );
  assert.ok(Date.now() - timeoutStartedAt < 100);

  let attempts = 0;
  setTelegramTransportForTests(async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("fetch failed");
      error.cause = { code: "ENETUNREACH" };
      throw error;
    }
    return {
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 1 } }),
    };
  });
  const retried = await sendMessage("retry pre-connect failure");
  assert.equal(attempts, 2);
  assert.equal(retried.result.message_id, 1);

  attempts = 0;
  setTelegramTransportForTests(async () => {
    attempts += 1;
    const error = new Error("ambiguous timeout");
    error.name = "TimeoutError";
    throw error;
  });
  assert.equal(await sendMessage("do not retry ambiguous timeout"), null);
  assert.equal(attempts, 1);

  const calls = [];
  setTelegramTransportForTests(async (url, options) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(options.body);
    calls.push({ method, text: body.text });
    if (method === "sendChatAction") {
      return { ok: true, json: async () => ({ ok: true, result: true }) };
    }
    if (method === "sendMessage" && calls.filter((call) => call.method === "sendMessage").length === 1) {
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 7 } }) };
    }
    if (method === "editMessageText") {
      return { ok: false, status: 400, text: async () => "message cannot be edited" };
    }
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 8 } }) };
  });

  const live = await createLiveMessage("Screening Cycle", "Starting");
  const delivered = await live.finalize("Final screening report");
  assert.equal(delivered, true);
  const sends = calls.filter((call) => call.method === "sendMessage");
  assert.equal(sends.length, 2);
  assert.match(sends[1].text, /Final screening report/);
  assert.equal(calls.filter((call) => call.method === "editMessageText").length, 1);

  calls.length = 0;
  const cycleLive = await createLiveMessage("Management Cycle", "Starting");
  const cycleDelivered = await cycleLive.finalizeAndNotify("Final management report");
  assert.equal(cycleDelivered, true);
  const cycleSends = calls.filter((call) => call.method === "sendMessage");
  assert.equal(cycleSends.length, 2);
  assert.equal(cycleSends[1].text, "Management Cycle\n\nFinal management report");

  console.log("telegram delivery behavior tests passed");
} finally {
  setTelegramTransportForTests();
  fs.rmSync(tempDir, { recursive: true, force: true });
}
