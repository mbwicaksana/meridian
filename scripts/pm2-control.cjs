'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'index.js');
const ECOSYSTEM = path.join(ROOT, 'ecosystem.config.cjs');
const ACTIONS = new Set(['status', 'start', 'stop', 'restart']);
const STATES = new Map([
  ['online', 'online'],
  ['stopped', 'stopped'],
  ['errored', 'errored'],
  ['waiting restart', 'restarting'],
  ['launching', 'launching'],
  ['stopping', 'stopping'],
]);
const ERROR_MESSAGES = {
  400: 'Invalid PM2 control action.',
  409: 'PM2 control refused: ownership, state, or live-process conflict.',
  503: 'PM2 control is temporarily unavailable.',
};

class ControlError extends Error {
  constructor(statusCode) {
    super(ERROR_MESSAGES[statusCode]);
    this.statusCode = statusCode;
  }
}

function runtime(state, managed, warning = null) {
  return {
    running: state === 'unknown' ? null : state === 'online',
    pid: null,
    source: 'pm2',
    state,
    managed,
    restarts: null,
    started_at: null,
    warning,
  };
}

function inspectRegistration(entries) {
  const unknown = () => ({
    id: null,
    runtime: runtime('unknown', false, 'PM2 registration could not be safely verified.'),
  });
  if (!Array.isArray(entries)) return unknown();
  if (entries.length === 0) return { id: null, runtime: runtime('missing', false) };
  // Never pick one entry from an ambiguous registry, even if only one looks valid.
  if (entries.length !== 1) return unknown();
  const entry = entries[0];
  if (!entry || typeof entry !== 'object') return unknown();
  const env = entry.pm2_env;
  if (!env || typeof env !== 'object') return unknown();
  const id = entry.pm_id;
  let state = STATES.get(env.status);
  if (entry.name !== 'meridian' || !Number.isSafeInteger(id) || id < 0 ||
      env.pm_exec_path !== SCRIPT || env.pm_cwd !== ROOT ||
      env.exec_mode !== 'fork_mode' || !state) return unknown();
  const pid = entry.pid;
  if (state === 'online' && (!Number.isSafeInteger(pid) || pid <= 0)) return unknown();

  const autorestart = env.autorestart;
  let warning = autorestart === false || autorestart === 'false' ? 'PM2 automatic restart is disabled.' : null;
  // PM2's backoff handling overwrites errored with waiting restart even when
  // the restart limit cleared created_at and no retry was scheduled.
  if (state === 'restarting' && pid === 0 && env.created_at === null) {
    state = 'errored';
    warning = 'PM2 restart limit reached; manual recovery is required.' + (warning ? ` ${warning}` : '');
  }
  const dto = runtime(state, true, warning);
  dto.pid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  const restarts = env.restart_time;
  const startedAt = env.pm_uptime;
  dto.restarts = Number.isSafeInteger(restarts) && restarts >= 0 ? restarts : null;
  dto.started_at = Number.isSafeInteger(startedAt) && startedAt > 0 ? startedAt : null;
  return { id, runtime: dto };
}

// Node options with separate operands must not be mistaken for the entry script.
const NODE_VALUE_OPTIONS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--env-file', '--env-file-if-exists',
  '--inspect-port', '--inspect-publish-uid', '--title', '--icu-data-dir',
  '--openssl-config', '--redirect-warnings', '--diagnostic-dir',
  '--dns-result-order', '--experimental-default-type', '--input-type',
  '--experimental-specifier-resolution', '--watch-path', '--trace-event-categories',
  '--max-old-space-size', '--max-semi-space-size', '--stack-size',
  '--heapsnapshot-signal', '--report-directory', '--report-dir', '--report-filename',
]);

function isAgentCommand(argv, cwd) {
  let ambiguousOption = false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') return !!argv[i + 1] && path.resolve(cwd, argv[i + 1]) === SCRIPT;
    if (arg === '-' || /^--(?:eval|print|run)(?:=|$)/.test(arg) || /^-[ep]/.test(arg)) {
      return false;
    }
    if (NODE_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=')) ambiguousOption = true;
      continue;
    }
    if (path.resolve(cwd, arg) === SCRIPT) return true;
    // An unfamiliar flag might consume this operand. Do not miss a later agent
    // entry point merely because this Node version's option grammar is unknown.
    if (ambiguousOption && argv.slice(i + 1).some(value => path.resolve(cwd, value) === SCRIPT)) {
      throw new ControlError(503);
    }
    return false;
  }
  return false;
}

function scanLiveAgents({ fsImpl = fs } = {}) {
  const pids = [];
  try {
    for (const name of fsImpl.readdirSync('/proc')) {
      if (!/^[1-9]\d*$/.test(name)) continue;
      const pid = Number(name);
      if (!Number.isSafeInteger(pid)) continue;
      const base = `/proc/${name}`;
      try {
        const cmdline = fsImpl.readFileSync(`${base}/cmdline`, 'utf8');
        const argv = cmdline.split('\0');
        const titledAgent = argv[0] === `node ${SCRIPT}` && cmdline.endsWith('\0') &&
          argv.slice(1).every(arg => arg === '');
        if (argv[argv.length - 1] === '') argv.pop();
        // Filter before readlink: unrelated users' /proc symlinks may be private.
        if (!titledAgent && !argv.slice(1).some(arg => path.basename(arg) === 'index.js')) continue;
        const exe = fsImpl.readlinkSync(`${base}/exe`).replace(/ \(deleted\)$/, '');
        if (!['node', 'nodejs'].includes(path.basename(exe))) continue;
        const cwd = fsImpl.readlinkSync(`${base}/cwd`);
        if (titledAgent || isAgentCommand(argv, cwd)) pids.push(pid);
      } catch (error) {
        // Processes may exit during enumeration; other failures must fail closed.
        if (error && (error.code === 'ENOENT' || error.code === 'ESRCH')) continue;
        throw new ControlError(503);
      }
    }
  } catch {
    throw new ControlError(503);
  }
  return pids;
}

function loadPm2({ env = process.env, fsImpl = fs, requireModule = require } = {}) {
  const modulePath = path.resolve(
    path.dirname(fsImpl.realpathSync(env.MERIDIAN_PM2_BIN || path.join(path.dirname(process.execPath), 'pm2'))),
    '..',
  );
  const api = requireModule(modulePath);
  return new api.custom({ pm2_home: env.PM2_HOME, silent: true });
}

function callPm2(pm2, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      pm2[method](...args, (error, result) => {
        if (error) reject(new ControlError(503));
        else resolve(result);
      });
    } catch {
      reject(new ControlError(503));
    }
  });
}

async function runControl(action, { pm2, scanProcesses = scanLiveAgents } = {}) {
  if (!ACTIONS.has(action)) throw new ControlError(400);
  try {
    pm2 = pm2 || loadPm2();
    if (action === 'status') {
      const alive = await new Promise(resolve => pm2.Client.pingDaemon(resolve));
      if (alive === false) return runtime('missing', false);
      if (alive !== true) throw new ControlError(503);
    }
    await callPm2(pm2, 'connect');
    const registration = inspectRegistration(await callPm2(pm2, 'describe', 'meridian'));
    const current = registration.runtime;
    if (action === 'status') return current;

    const allowed = action === 'start' ? ['stopped', 'errored', 'missing'] :
      action === 'stop' ? ['online', 'launching', 'restarting', 'stopping'] :
        ['online', 'restarting', 'launching', 'errored'];
    if (!allowed.includes(current.state) || (!current.managed && current.state !== 'missing')) {
      throw new ControlError(409);
    }
    if (action === 'start' || action === 'restart') {
      const livePids = await scanProcesses();
      if (!Array.isArray(livePids) || livePids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) {
        throw new ControlError(503);
      }
      if (livePids.some(pid => pid !== current.pid)) throw new ControlError(409);
    }

    if (action === 'start' && current.state === 'missing') {
      await callPm2(pm2, 'start', ECOSYSTEM, { only: 'meridian' });
    } else {
      // Public stop/restart selectors can prefer a numeric process name over an
      // ID. The RPC methods address only the verified registry ID.
      if (action === 'stop' || ['restarting', 'errored'].includes(current.state)) {
        await callPm2(pm2.Client, 'executeRemote', 'stopProcessId', registration.id);
        if (action !== 'stop') {
          const stopped = inspectRegistration(await callPm2(pm2, 'describe', 'meridian'));
          if (!stopped.runtime.managed || stopped.id !== registration.id) throw new ControlError(409);
          if (stopped.runtime.state !== 'stopped' || stopped.runtime.pid !== null) throw new ControlError(503);
        }
      }
      if (action !== 'stop') {
        await callPm2(pm2.Client, 'executeRemote', 'restartProcessId', { id: registration.id, env: {} });
      }
    }
    // Do not save/dump the shared PM2 registry here; persistence is a caller policy.
    const final = inspectRegistration(await callPm2(pm2, 'describe', 'meridian'));
    if (!final.runtime.managed || (current.managed && final.id !== registration.id)) throw new ControlError(409);
    const expected = action === 'stop' ? ['stopped'] : ['online', 'launching', 'restarting', 'errored'];
    if (!expected.includes(final.runtime.state) || (action === 'stop' && final.runtime.pid !== null)) {
      throw new ControlError(503);
    }
    return { action, runtime: final.runtime };
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError(503);
  } finally {
    if (pm2) {
      try { await pm2.disconnect(); } catch { /* Never expose PM2 errors or environment. */ }
    }
  }
}

async function runCli(args, { pm2, scanProcesses, stdout = process.stdout, stderr = process.stderr } = {}) {
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  const discard = (chunk, encoding, callback) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') done();
    return true;
  };
  let result;
  let failure;
  // PM2 can log during require/connect despite its silent option. Only the CLI
  // owns these streams; the dependency-injected control API never patches them.
  process.stdout.write = discard;
  process.stderr.write = discard;
  try {
    if (!Array.isArray(args) || args.length !== 1) throw new ControlError(400);
    result = await runControl(args[0], { pm2, scanProcesses });
  } catch (error) {
    const statusCode = error instanceof ControlError ? error.statusCode : 503;
    failure = { error: ERROR_MESSAGES[statusCode], statusCode };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  if (failure) {
    stderr.write(`${JSON.stringify(failure)}\n`);
    return 1;
  }
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

async function runMain(args, {
  env = process.env, fsImpl = fs, spawn = require('node:child_process').spawn,
  home = require('node:os').homedir, cli = runCli,
  stdout = process.stdout, stderr = process.stderr,
} = {}) {
  try {
    const locked = args.length === 2 && args[0] === '--locked' && args[1] !== 'status';
    const action = locked ? args[1] : args[0];
    if ((!locked && args.length !== 1) || !ACTIONS.has(action)) throw new ControlError(400);
    const pm2Home = env.PM2_HOME === undefined ? path.join(home(), '.pm2') : env.PM2_HOME;
    if (!path.isAbsolute(pm2Home)) throw new ControlError(400);
    env.PM2_HOME = pm2Home;
    if (action === 'status' || locked) return await cli([action], { stdout, stderr });

    fsImpl.mkdirSync(pm2Home, { recursive: true, mode: 0o700 });
    const childEnv = { PM2_HOME: pm2Home };
    for (const key of ['HOME', 'PATH', 'MERIDIAN_PM2_BIN']) {
      if (env[key] !== undefined) childEnv[key] = env[key];
    }
    const result = await new Promise((resolve, reject) => {
      // --no-fork replaces flock with Node, retaining the kernel lock until
      // disconnect, final validation, and JSON output have all completed.
      const child = spawn('/usr/bin/flock', [
        '-n', '-E', '75', '--no-fork', path.join(pm2Home, 'meridian-control.lock'),
        process.execPath, __filename, '--locked', action,
      ], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { out += chunk; });
      child.stderr.on('data', chunk => { err += chunk; });
      child.once('error', reject);
      child.once('close', code => resolve({ code, out, err }));
    });
    if (result.code === 75) throw new ControlError(409);
    if (result.code === 0 && result.err === '') {
      stdout.write(result.out);
      return 0;
    }
    // Forward only our canonical errors, never flock/Node diagnostics.
    for (const statusCode of [400, 409, 503]) {
      if (result.code === 1 && result.out === '' &&
          result.err === `${JSON.stringify({ error: ERROR_MESSAGES[statusCode], statusCode })}\n`) {
        throw new ControlError(statusCode);
      }
    }
    throw new ControlError(503);
  } catch (error) {
    const statusCode = error instanceof ControlError ? error.statusCode : 503;
    stderr.write(`${JSON.stringify({ error: ERROR_MESSAGES[statusCode], statusCode })}\n`);
    return 1;
  }
}

module.exports = { ROOT, inspectRegistration, scanLiveAgents, loadPm2, runControl, runCli, runMain };

if (require.main === module) {
  runMain(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
