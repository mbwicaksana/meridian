import assert from "node:assert/strict";
import fs from "node:fs";
import { VERSION } from "../version.js";
import { config } from "../config.js";
import { evaluateScreeningBlackout, toScreeningBlackoutBlock } from "../screening-blackout.js";
const read = p => JSON.parse(fs.readFileSync(new URL(p, import.meta.url), "utf8"));
assert.equal(VERSION, read("../package.json").version);
assert.equal(read("../package-lock.json").version, VERSION);
assert.equal(read("../package-lock.json").packages[""].version, VERSION);
assert.equal(typeof read("../user-config.json").screeningBlackoutEnabled, "boolean");
// Exercise disabled behavior explicitly, independent of the operator's live policy.
const disabled = { ...config.screeningBlackout, enabled: false };
assert.equal(toScreeningBlackoutBlock(evaluateScreeningBlackout("2026-10-02T18:30:00Z", disabled)), null);
console.log("Runtime version and disabled blackout passed");
