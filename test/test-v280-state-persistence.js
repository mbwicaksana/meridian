import assert from "node:assert/strict";
import vm from "node:vm";
import { test } from "node:test";
import { install } from "./test-v280-state-harness.js";

function writer(failure) {
  const original = JSON.stringify({ positions: { protected: { closed: false } } });
  const files = new Map([["state", original]]);
  const descriptors = new Set();
  const counts = { opens: 0, closes: 0, renames: 0 };
  const fail = (operation) => { if (failure === operation) throw new Error(`injected ${operation}`); };
  const context = vm.createContext({
    STATE_FILE: "state", STATE_FILE_TMP: "tmp", log: () => {},
    fs: {
      existsSync: (name) => files.has(name),
      readFileSync: (name) => {
        fail("read");
        if (!files.has(name)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return files.get(name);
      },
      writeFileSync: (name, data) => { files.set(name, data.slice(0, 10)); fail("write"); files.set(name, data); },
      openSync: () => { fail("open"); const fd = counts.opens++; descriptors.add(fd); return fd; },
      fsyncSync: (fd) => { assert.ok(descriptors.has(fd)); fail("fsync"); },
      closeSync: (fd) => { assert.ok(descriptors.delete(fd)); counts.closes++; },
      renameSync: (from, to) => {
        assert.equal(descriptors.size, 0, "close before rename");
        fail("rename"); JSON.parse(files.get(from)); files.set(to, files.get(from)); files.delete(from); counts.renames++;
      },
    },
  });
  install(context, "state.js", ["load", "save", "setLastBriefingDate"]);
  return { context, files, descriptors, counts, original };
}

test("AC05: 1000 saves close every descriptor before atomic publication", () => {
  const h = writer();
  for (let i = 0; i < 1000; i++) {
    h.context.save({ positions: { protected: { closed: false } }, sequence: i });
    assert.equal(JSON.parse(h.files.get("state")).sequence, i);
    assert.equal(h.descriptors.size, 0);
  }
  assert.deepEqual(h.counts, { opens: 1000, closes: 1000, renames: 1000 });
});

for (const failure of ["write", "open", "fsync", "rename"]) {
  test(`AC05: ${failure} failure cannot leak descriptors or publish partial JSON`, () => {
    const h = writer(failure);
    // fsync remains best effort; write and rename failures remain fatal.
    if (["open", "fsync"].includes(failure)) h.context.save({ positions: { protected: { closed: false } } });
    else assert.throws(() => h.context.save({ positions: {} }), new RegExp(failure));
    assert.equal(h.descriptors.size, 0);
    assert.equal(h.counts.opens, h.counts.closes);
    assert.equal(JSON.parse(h.files.get("state")).positions.protected.closed, false);
    if (["write", "rename"].includes(failure)) assert.equal(h.files.get("state"), h.original);
  });
}

for (const failure of ["read", "malformed", "shape"]) {
  test(`unreadable existing state (${failure}) blocks a following registry mutation`, () => {
    const h = writer(failure);
    if (failure === "malformed") h.files.set("state", "{torn");
    if (failure === "shape") h.files.set("state", "{\"positions\":[]}");
    const before = h.files.get("state");
    assert.throws(() => h.context.setLastBriefingDate());
    assert.equal(h.files.get("state"), before);
    assert.equal(h.counts.renames, 0);
  });
}

test("a genuinely missing state can still be initialized", () => {
  const h = writer();
  h.files.delete("state");
  h.context.setLastBriefingDate();
  assert.deepEqual(JSON.parse(h.files.get("state")).positions, {});
});
