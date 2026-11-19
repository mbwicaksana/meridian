import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-external-close-"));
const statePath = path.join(directory, "state.json");
const lessonsPath = path.join(directory, "lessons.json");
process.env.MERIDIAN_STATE_PATH = statePath;
process.env.MERIDIAN_LESSONS_PATH = lessonsPath;

const oldDeployment = new Date(Date.now() - 10 * 60_000).toISOString();
const walletA = "WalletA1111111111111111111111111111111111111";
const walletB = "WalletB1111111111111111111111111111111111111";
const openState = (owner_wallet = walletA) => ({
  positions: {
    "position-a": { position: "position-a", owner_wallet, deployed_at: oldDeployment, closed: false, notes: [] },
  },
  recentEvents: [],
});

try {
  const state = await import(`../state.js?external-close=${Date.now()}`);
  const lessons = await import(`../lessons.js?external-close=${Date.now()}`);
  const prepare = (position) => {
    if (lessons.hasValidPerformanceForPosition(position)) return { success: true, recorded: true };
    return lessons.beginPerformancePending(position, "external-close-attempt");
  };
  let called = false;

  fs.writeFileSync(statePath, JSON.stringify(openState()));
  fs.writeFileSync(lessonsPath, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));
  await state.syncOpenPositions([], {
    isComplete: true,
    walletAddress: walletA,
    verifyMissing: async () => ({ verified: true, closed: true, commitment: "finalized", context_slot: 42 }),
    prepareCloseAccounting(position) {
      const result = prepare(position);
      assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions[position].closed, false);
      assert.equal(JSON.parse(fs.readFileSync(lessonsPath, "utf8")).performance_pending[0].position, position);
      return result;
    },
  });
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, true);
  assert.equal(state.getTrackedPositions(true, walletA).length, 0, "verified close immediately releases capacity");
  assert.equal(lessons.listPerformancePending().length, 1, "settlement may remain pending");
  assert.equal(JSON.parse(fs.readFileSync(lessonsPath, "utf8")).performance.length, 0, "unknown PnL is not recorded as zero");
  const restarted = await import(`../state.js?restart=${Date.now()}`);
  assert.equal(restarted.getTrackedPositions(true, walletA).length, 0);
  await restarted.syncOpenPositions([], { isComplete: true, walletAddress: walletA,
    verifyMissing: async () => ({ verified: true, closed: true }), prepareCloseAccounting: prepare });
  assert.equal(lessons.listPerformancePending().length, 1, "restart does not duplicate pending accounting");

  fs.writeFileSync(statePath, JSON.stringify(openState()));
  fs.writeFileSync(lessonsPath, JSON.stringify({ lessons: [], performance: [], performance_pending: {} }));
  await state.syncOpenPositions([], {
    isComplete: true,
    walletAddress: walletA,
    verifyMissing: async () => ({ verified: true, closed: true, commitment: "finalized", context_slot: 43 }),
    prepareCloseAccounting: prepare,
  });
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, false);

  fs.writeFileSync(statePath, JSON.stringify(openState(walletA)));
  fs.writeFileSync(lessonsPath, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));
  called = false;
  await state.syncOpenPositions([], {
    isComplete: true,
    walletAddress: walletB,
    prepareCloseAccounting: () => {
      called = true;
      return { success: true };
    },
  });
  assert.equal(called, false);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, false);
  assert.equal(JSON.parse(fs.readFileSync(lessonsPath, "utf8")).performance_pending.length, 0);

  fs.writeFileSync(statePath, JSON.stringify(openState(null)));
  called = false;
  await state.syncOpenPositions([], {
    isComplete: true,
    walletAddress: walletA,
    prepareCloseAccounting: () => {
      called = true;
      return { success: true };
    },
  });
  assert.equal(called, false);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, false);

  await state.syncOpenPositions(["position-a"], {
    isComplete: true,
    walletAddress: walletA,
    prepareCloseAccounting: () => {
      called = true;
      return { success: true };
    },
  });
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].owner_wallet, walletA);
  assert.equal(state.getTrackedPositions(true, walletA).length, 1);
  assert.equal(state.getTrackedPositions(true, walletB).length, 0);
  assert.equal(state.trackPosition({ position: "position-a", owner_wallet: walletB, pool: "pool-b" }), false);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].owner_wallet, walletA);

  fs.writeFileSync(statePath, JSON.stringify(openState(walletA)));
  called = false;
  await state.syncOpenPositions([], {
    isComplete: true,
    prepareCloseAccounting: () => {
      called = true;
      return { success: true };
    },
  });
  assert.equal(called, false);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, false);

  await state.syncOpenPositions([], {
    isComplete: false,
    walletAddress: walletA,
    prepareCloseAccounting: () => {
      called = true;
      return { success: true };
    },
  });
  assert.equal(called, false);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, false);

  for (const malformedCompleteness of [null, 0, "true"]) {
    called = false;
    await state.syncOpenPositions([], {
      isComplete: malformedCompleteness,
      walletAddress: walletA,
      prepareCloseAccounting: () => {
        called = true;
        return { success: true };
      },
    });
    assert.equal(called, false);
    assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).positions["position-a"].closed, false);
  }

  console.log("external close synchronization tests passed");
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
