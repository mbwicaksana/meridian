# Meridian v2.1.2 Rollout Record

- Operator approval: explicit approval received in-session
- Rollout time: `2026-07-24T07:17:18Z`
- Prior stop-loss pair: `-50/-50`
- New stop-loss pair: `-30/-30`
- Mutation: temp-file write, file `fsync`, atomic rename, directory `fsync`
- Guard mode after rollout: `shadow`
- Guard live release capability: `false`
- tmux target: `meridian:0.0`
- Runtime after restart: `dlmm-agent@2.1.2`
- Runtime process after restart: one `node index.js` process, PID `3842279`
- Open positions recorded before rollout: 2
- Open positions observed after restart: 2
- Affected positions:
  - `99yU4A11juHsM4sqzke9p3cKVPBxWoS9kHqyi3inQuN7`
  - `3k5DiwdVoguuEe7UZmzBtCVQupdNHV7iXCFRzGWaL4g9`
- Production pair validation: accepted, effective threshold `-30`
- Forward telemetry verification: source observation identity, source time, bin
  step, range signature, content fingerprint, scan ID, and complete-scan marker
  present in a post-restart snapshot
- Offline verification: `npm test` passed
- Historical replay: 100,505 observations across 27 positions; 7/7
  catastrophic confirmations and 0/17 settled-winner confirmations
- Replay output SHA-256: `9506bcc5939a93f048543c0c899db1ce287658c214525fbc042f69e4cd798b6e`
