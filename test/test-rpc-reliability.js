import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";

process.env.RPC_URL = "https://primary.invalid";
process.env.RPC_URL_FALLBACK = "https://fallback.invalid";

const {
  getFallbackRpcConnection,
  getParsedTokenAccountsByOwnerScalable,
  getProgramAccountsScalable,
  getPnlRpcConnection,
  getPrimaryRpcConnection,
  isRetryableRpcReadError,
  resetRpcConnectionsForTests,
  rpcRead,
} = await import("../tools/rpc.js");

test.afterEach(() => resetRpcConnectionsForTests());

test('wallet reads pass only the commitment to the legacy web3 method', async () => {
  const owner = new PublicKey('11111111111111111111111111111111');
  const received = [];
  const connection = { getParsedTokenAccountsByOwner: async (_owner, _filter, commitment) => received.push(commitment) };
  for (const options of [undefined, {}, 'confirmed', { commitment: 'finalized' }]) {
    await getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: owner }, options);
  }
  assert.deepEqual(received, [undefined, undefined, 'confirmed', 'finalized']);
});

test("Helius prefers V2, preserves slice and never returns partial pages", async () => {
  let legacy = 0, pages = 0;
  const connection = {
    rpcEndpoint: "https://mainnet.helius-rpc.com/?api-key=test",
    getProgramAccounts: async () => { legacy++; return []; },
    _rpcRequest: async (method, params) => {
      assert.equal(method, "getProgramAccountsV2");
      assert.deepEqual(params[1].dataSlice, { offset: 0, length: 0 });
      pages++;
      if (pages === 2) return { error: { code: 429, message: "rate limit" } };
      return { result: { context: { slot: 123 }, value: { accounts: [], paginationKey: "next" } } };
    },
  };
  await assert.rejects(getProgramAccountsScalable(connection, new PublicKey("11111111111111111111111111111111"),
    { dataSlice: { offset: 0, length: 0 } }), /rate limit/);
  assert.equal(pages, 2);
  assert.equal(legacy, 0);
});

test("connections are shared by endpoint and primary differs from fallback", () => {
  assert.equal(getPrimaryRpcConnection(), getPrimaryRpcConnection());
  assert.equal(getPnlRpcConnection(), getPrimaryRpcConnection());
  assert.notEqual(getFallbackRpcConnection(), getPrimaryRpcConnection());
});

test("reset recreates shared connections", () => {
  const first = getPrimaryRpcConnection();
  resetRpcConnectionsForTests();
  assert.notEqual(getPrimaryRpcConnection(), first);
});

test("transient read failures use fallback exactly once", async () => {
  for (const error of [new Error("429 Too Many Requests"), new Error("request timeout"), new Error("HTTP 503"),
    new Error("account index service overloaded, please use getProgramAccountsV2")]) {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const result = await rpcRead(connection => {
      if (connection.id === "primary") { primaryCalls++; throw error; }
      fallbackCalls++;
      return "fallback-value";
    }, { primary: { id: "primary" }, fallback: { id: "fallback" }, operationName: "test_read" });
    assert.equal(result, "fallback-value");
    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 1);
  }
});

test("Helius V2 account reads paginate every page after an index overload", async () => {
  const calls = [];
  const accountPubkeys = ["11111111111111111111111111111111", "SysvarRent111111111111111111111111111111111"];
  const ownerPubkey = "11111111111111111111111111111111";
  const connection = {
    getParsedTokenAccountsByOwner: async () => { throw new Error("account index service overloaded, use getTokenAccountsByOwnerV2"); },
    getProgramAccounts: async () => { throw new Error("account index service overloaded, use getProgramAccountsV2"); },
    async _rpcRequest(method, params) {
      calls.push({ method, params });
      const cursor = params.at(-1).paginationKey;
      const index = cursor ? 1 : 0;
      const accounts = method === "getProgramAccountsV2"
        ? [{ pubkey: accountPubkeys[index], account: { owner: ownerPubkey, data: [Buffer.from(`page-${index}`).toString("base64"), "base64"], lamports: 1, executable: false, rentEpoch: 0 } }]
        : [{ pubkey: accountPubkeys[index], account: { owner: ownerPubkey, data: { parsed: { info: {
          mint: accountPubkeys[index], tokenAmount: { amount: "0", decimals: 9, uiAmount: 0, uiAmountString: "0" },
        } }, program: "spl-token", space: 165 }, lamports: 1, executable: false, rentEpoch: 0 } }];
      return { result: { context: { slot: 123 }, value: { accounts, paginationKey: cursor ? null : "next" } } };
    },
  };
  const owner = { toString: () => "owner" };
  const program = { toString: () => "program" };
  const tokens = await getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: program });
  const programs = await getProgramAccountsScalable(connection, program, { filters: [] });
  assert.deepEqual(tokens.value.map(entry => entry.pubkey.toString()), accountPubkeys);
  assert.ok(tokens.value.every(entry => entry.account.owner instanceof PublicKey));
  assert.deepEqual(programs.map(entry => entry.pubkey.toString()), accountPubkeys);
  assert.deepEqual(programs.map(entry => entry.account.data.toString()), ["page-0", "page-1"]);
  assert.deepEqual(calls.map(call => call.method), ["getTokenAccountsByOwnerV2", "getTokenAccountsByOwnerV2", "getProgramAccountsV2", "getProgramAccountsV2"]);
  assert.ok(calls.every(call => call.params.at(-1).limit === 1000));
  assert.equal(calls.find(call => call.method === "getProgramAccountsV2").params.at(-1).encoding, "base64");
});

test("malformed V2 pagination preserves overload so fallback RPC is attempted", async () => {
  const overload = new Error("account index service overloaded, use getProgramAccountsV2");
  const primary = {
    getProgramAccounts: async () => { throw overload; },
    _rpcRequest: async () => ({ result: { malformed: true } }),
  };
  const fallback = { getProgramAccounts: async () => ["fallback-account"] };
  const result = await rpcRead(connection => getProgramAccountsScalable(connection, { toString: () => "program" }), {
    primary, fallback, operationName: "program_accounts",
  });
  assert.deepEqual(result, ["fallback-account"]);
});

test("malformed V2 account decoding also preserves overload for provider fallback", async () => {
  const overload = new Error("account index service overloaded, use getProgramAccountsV2");
  const primary = {
    getProgramAccounts: async () => { throw overload; },
    _rpcRequest: async () => ({ result: { context: { slot: 1 }, value: {
      accounts: [{ pubkey: "bad", account: { owner: "bad", data: ["", "base64"] } }], paginationKey: null,
    } } }),
  };
  const fallback = { getProgramAccounts: async () => ["fallback-account"] };
  const program = new PublicKey("11111111111111111111111111111111");
  assert.deepEqual(await rpcRead(connection => getProgramAccountsScalable(connection, program), {
    primary, fallback, operationName: "program_accounts_decode",
  }), ["fallback-account"]);
});

test("missing V2 context and non-jsonParsed token data preserve overload for fallback", async () => {
  for (const result of [
    { value: { accounts: [], paginationKey: null } },
    { context: { slot: 1 }, value: { accounts: [{
      pubkey: "11111111111111111111111111111111",
      account: { owner: "11111111111111111111111111111111", data: ["", "base64"] },
    }], paginationKey: null } },
  ]) {
    const overload = new Error("account index service overloaded, use getTokenAccountsByOwnerV2");
    const primary = {
      getParsedTokenAccountsByOwner: async () => { throw overload; },
      _rpcRequest: async () => ({ result }),
    };
    const fallback = { getParsedTokenAccountsByOwner: async () => ({ value: ["fallback-account"] }) };
    const owner = new PublicKey("11111111111111111111111111111111");
    const value = await rpcRead(connection => getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: owner }), {
      primary, fallback, operationName: "token_accounts_decode",
    });
    assert.deepEqual(value, { value: ["fallback-account"] });
  }
});

test("malformed parsed token amounts preserve overload for provider fallback", async () => {
  for (const tokenAmount of [
    { amount: "not-an-integer", decimals: 9 },
    { amount: 9007199254740992, decimals: 9 },
    { amount: "1", decimals: -1 },
    { amount: "1" },
  ]) {
    const overload = new Error("account index service overloaded, use getTokenAccountsByOwnerV2");
    const account = {
      pubkey: "11111111111111111111111111111111",
      account: { owner: "11111111111111111111111111111111", data: { parsed: { info: {
        mint: "11111111111111111111111111111111", tokenAmount,
      } } } },
    };
    const primary = {
      getParsedTokenAccountsByOwner: async () => { throw overload; },
      _rpcRequest: async () => ({ result: { context: { slot: 1 }, value: { accounts: [account], paginationKey: null } } }),
    };
    const fallback = { getParsedTokenAccountsByOwner: async () => ({ value: ["fallback-account"] }) };
    const owner = new PublicKey("11111111111111111111111111111111");
    assert.deepEqual(await rpcRead(connection => getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: owner }), {
      primary, fallback, operationName: "token_amount_decode",
    }), { value: ["fallback-account"] });
  }
});

test("successful empty values never trigger fallback", async () => {
  for (const value of [null, 0, [], { value: [] }]) {
    let fallbackCalls = 0;
    assert.deepEqual(await rpcRead(connection => {
      if (connection.id === "fallback") fallbackCalls++;
      return value;
    }, { primary: { id: "primary" }, fallback: { id: "fallback" } }), value);
    assert.equal(fallbackCalls, 0);
  }
});

test("application and program errors remain primary-only", async () => {
  for (const error of [
    new Error("Invalid params"),
    new Error("Program failed to complete"),
    new Error("Account owner mismatch"),
    new Error("Invalid params: timeout must be <= 503"),
    Object.assign(new Error("Invalid parameter: timeout must be <= 503"), { code: -32602 }),
    Object.assign(new Error("request timeout"), { code: -32602 }),
  ]) {
    let fallbackCalls = 0;
    await assert.rejects(() => rpcRead(connection => {
      if (connection.id === "fallback") fallbackCalls++;
      throw error;
    }, { primary: { id: "primary" }, fallback: { id: "fallback" } }), error);
    assert.equal(fallbackCalls, 0);
    assert.equal(isRetryableRpcReadError(error), false);
  }
});

test("both-provider failure is bounded", async () => {
  let calls = 0;
  await assert.rejects(() => rpcRead(() => {
    calls++;
    throw new Error(calls === 1 ? "request timeout" : "fallback unavailable");
  }, { primary: {}, fallback: {} }), /fallback unavailable/);
  assert.equal(calls, 2);
});
