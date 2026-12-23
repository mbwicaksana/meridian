// One wallet can spend the same SOL/ATA balance from several entry points.
// Never queue a signed decision: on contention the next scan must decide again.
export function createWalletWriter() {
  let active = null;
  let revision = 0;
  let emergencyUntil = 0;
  let entries = new AbortController();
  const closing = new Map();
  const waiting = [];
  let stopped = false;
  function release(owner) {
    if (active !== owner) return;
    const next = waiting.shift();
    active = next?.owner ?? null;
    next?.resume();
  }
  return {
    stop() { stopped = true; entries.abort(); },
    get busy() { return active !== null || closing.size !== 0; },
    // Detect even a write that began and ended between two balance checks.
    get revision() { return revision; },
    get canClose() { return active === null; },
    get emergency() { return Date.now() < emergencyUntil; },
    // Only unsigned entry reads subscribe. Never interrupt a submitted write
    // or its reconciliation, even if a stop is waiting for the wallet.
    get entrySignal() {
      if (entries.signal.aborted && !stopped && !this.emergency) entries = new AbortController();
      return entries.signal;
    },
    prioritizeStop() { emergencyUntil = Date.now() + 6_000; entries.abort(); },
    closing(position) { return closing.has(position); },
    // Only after all withdrawal signatures are confirmed. While this owner
    // reads settlement, another position may exit. Its swap must reacquire
    // the single writer, and entries/claims stay excluded for the whole close.
    beginSettlement(position) {
      const owner = closing.get(position);
      if (owner && active === owner) release(owner);
    },
    async resumeClose(position) {
      const owner = closing.get(position);
      if (!owner || active === owner) return;
      if (!active) { active = owner; return; }
      await new Promise(resume => waiting.push({owner, resume}));
    },
    async run(name, position, execute) {
      if (stopped) return {success:false, blocked:true, block_code:'shutdown', reason:'Shutting down'};
      if (name !== 'close_position' && this.emergency) return { success: false, blocked: true, block_code: 'stop_loss_priority', reason: 'Stop loss has priority' };
      if (active || closing.has(position) || (closing.size && name !== 'close_position')) {
        return { success: false, blocked: true, block_code: 'wallet_write_busy', reason: `Wallet busy: ${active?.name ?? 'settlement'}` };
      }
      const owner = { name, position };
      revision++;
      active = owner;
      if (name === 'close_position') closing.set(position, owner);
      try { return await execute(); }
      finally {
        if (closing.get(position) === owner) closing.delete(position);
        release(owner);
      }
    },
  };
}

export const walletWriter = createWalletWriter();

export function exitPriority(action) {
  if (action?.exit_action === 'STOP_LOSS') return 0;
  if (['TRAILING_TP', 'TAKE_PROFIT', 'RECOVERY_GUARD'].includes(action?.exit_action)) return 1;
  return action?.action === 'CLOSE' ? 2 : 3;
}
