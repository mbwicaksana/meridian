'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const {
  ROOT, inspectRegistration, scanLiveAgents, loadPm2, runControl, runCli, runMain,
} = require('../scripts/pm2-control.cjs');

const SECRET = 'SENSITIVE_ENVIRONMENT_SENTINEL';
const DTO_KEYS = ['running', 'pid', 'source', 'state', 'managed', 'restarts', 'started_at', 'warning'];

function entry(status = 'online', overrides = {}) {
  return {
    name: 'meridian',
    pm_id: 17,
    pid: status === 'stopped' || status === 'errored' ? 0 : 321,
    pm2_env: {
      status,
      pm_exec_path: path.join(ROOT, 'index.js'),
      pm_cwd: ROOT,
      exec_mode: 'fork_mode',
      pm_uptime: 1720000000000,
      created_at: 1720000000000,
      restart_time: 3,
      autorestart: true,
      ...overrides,
    },
  };
}

function mockPm2(initial = [entry()], failures = {}) {
  let registry = initial;
  const calls = [];
  const pm2 = { calls };
  for (const method of ['connect', 'describe', 'start']) {
    pm2[method] = (...args) => {
      const callback = args.pop();
      calls.push([method, ...args]);
      if (failures[method]) return callback(new Error(SECRET));
      if (method === 'start') registry = [entry()];
      callback(null, method === 'describe' ? registry : undefined);
    };
  }
  pm2.Client = {
    pingDaemon(callback) { calls.push(['pingDaemon']); callback(true); },
    executeRemote(method, args, callback) {
      calls.push([method, args]);
      assert.ok(['stopProcessId', 'restartProcessId'].includes(method));
      assert.deepEqual(args, method === 'stopProcessId' ? 17 : { id: 17, env: {} });
      if (failures[method]) return callback(new Error(SECRET));
      registry = registry.map(item => ({
        ...item,
        pid: method === 'stopProcessId' ? 0 : 321,
        pm2_env: { ...item.pm2_env, status: method === 'stopProcessId' ? 'stopped' : 'online' },
      }));
      callback(null, undefined);
    },
  };
  pm2.stop = pm2.restart = () => assert.fail('Public selectors can match numeric names');
  pm2.disconnect = () => {
    calls.push(['disconnect']);
    if (failures.disconnect) throw new Error(SECRET);
  };
  pm2.save = pm2.dump = () => { throw new Error('Must not persist the shared registry'); };
  return pm2;
}

function mutations(pm2) {
  return pm2.calls.filter(([method]) => ['start', 'stopProcessId', 'restartProcessId'].includes(method));
}

async function rejectsCode(operation, statusCode) {
  await assert.rejects(operation, error => {
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.message.includes(SECRET), false);
    assert.equal(JSON.stringify(error).includes(SECRET), false);
    assert.equal(error.cause, undefined);
    return true;
  });
}

test('requiring the helper performs no PM2, process, or filesystem operations', () => {
  const source = fs.readFileSync(require.resolve('../scripts/pm2-control.cjs'), 'utf8');
  const module = { exports: {} };
  const forbidden = new Proxy({}, { get() { assert.fail('Import must not inspect runtime dependencies'); } });
  vm.runInNewContext(source, {
    __dirname: path.join(ROOT, 'scripts'),
    module,
    process: forbidden,
    require(name) {
      if (name === 'node:path') return path;
      if (name === 'node:fs') return forbidden;
      assert.fail('Import must not load PM2');
    },
  });
  assert.equal(ROOT, path.resolve(__dirname, '..'));
  for (const name of ['inspectRegistration', 'scanLiveAgents', 'loadPm2', 'runControl', 'runCli', 'runMain']) {
    assert.equal(typeof module.exports[name], 'function');
  }
});

test('status exposes exactly the DTO and reads only allowlisted registration metadata', async () => {
  const record = entry();
  const fields = new Set([
    'status', 'pm_exec_path', 'pm_cwd', 'exec_mode', 'pm_uptime', 'restart_time', 'autorestart', 'created_at',
  ]);
  record.pm2_env = new Proxy(record.pm2_env, {
    get(target, key) {
      assert.ok(fields.has(key), `Unexpected environment field: ${String(key)}`);
      return target[key];
    },
    ownKeys() { throw new Error(SECRET); },
  });
  const guarded = new Proxy(record, {
    get(target, key) {
      assert.ok(['name', 'pid', 'pm_id', 'pm2_env'].includes(key));
      return target[key];
    },
    ownKeys() { throw new Error(SECRET); },
  });
  const pm2 = mockPm2([guarded]);
  const result = await runControl('status', {
    pm2,
    scanProcesses() { assert.fail('status must not scan'); },
  });
  assert.deepEqual(Object.keys(result), DTO_KEYS);
  assert.deepEqual(result, {
    running: true, pid: 321, source: 'pm2', state: 'online', managed: true,
    restarts: 3, started_at: 1720000000000, warning: null,
  });
  assert.deepEqual(pm2.calls, [['pingDaemon'], ['connect'], ['describe', 'meridian'], ['disconnect']]);
});

test('status normalizes transitions, stopped, errored, and missing without mutation', async () => {
  for (const [status, state] of [
    ['waiting restart', 'restarting'], ['launching', 'launching'], ['stopping', 'stopping'],
    ['stopped', 'stopped'], ['errored', 'errored'],
  ]) {
    const pm2 = mockPm2([entry(status)]);
    const result = await runControl('status', { pm2 });
    assert.equal(result.state, state);
    assert.equal(result.running, false);
    assert.equal(result.managed, true);
    assert.deepEqual(mutations(pm2), []);
  }
  assert.deepEqual(await runControl('status', { pm2: mockPm2([]) }), {
    running: false, pid: null, source: 'pm2', state: 'missing', managed: false,
    restarts: null, started_at: null, warning: null,
  });
});

test('status checks daemon availability without launching an absent daemon', async () => {
  const pm2 = mockPm2();
  pm2.Client.pingDaemon = callback => { pm2.calls.push(['pingDaemon']); callback(false); };
  assert.equal((await runControl('status', { pm2 })).state, 'missing');
  assert.deepEqual(pm2.calls, [['pingDaemon'], ['disconnect']]);
});

test('restart-limit waiting state is errored, recoverable, and warnings are allowlisted', async () => {
  const record = { ...entry('waiting restart', { created_at: null }), pid: 0 };
  const status = await runControl('status', { pm2: mockPm2([record]) });
  assert.equal(status.state, 'errored');
  assert.equal(status.running, false);
  assert.match(status.warning, /restart limit/);
  for (const action of ['start', 'restart']) {
    const pm2 = mockPm2([record]);
    await runControl(action, { pm2, scanProcesses: () => [] });
    assert.deepEqual(mutations(pm2), [['stopProcessId', 17], ['restartProcessId', { id: 17, env: {} }]]);
  }
  for (const autorestart of [false, 'false']) {
    assert.match(inspectRegistration([entry('online', { autorestart })]).runtime.warning, /automatic restart is disabled/);
  }
  assert.equal(inspectRegistration([entry('online', { autorestart: SECRET })]).runtime.warning, null);
  assert.equal(inspectRegistration([entry('waiting restart', { created_at: null })]).runtime.state, 'restarting');
  assert.equal(inspectRegistration([{ ...entry('waiting restart'), pid: 0 }]).runtime.state, 'restarting');
});

test('optional numeric metadata cannot leak arbitrary values', () => {
  const record = entry('stopped', { pm_uptime: { secret: SECRET }, restart_time: SECRET });
  record.pid = SECRET;
  const result = inspectRegistration([record]).runtime;
  assert.equal(result.pid, null);
  assert.equal(result.restarts, null);
  assert.equal(result.started_at, null);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('all supported action/state combinations route by id, not name', async () => {
  for (const [action, states] of [
    ['start', ['stopped', 'errored']],
    ['stop', ['online', 'launching', 'waiting restart', 'stopping']],
    ['restart', ['online', 'waiting restart', 'launching', 'errored']],
  ]) {
    for (const state of states) {
      const pm2 = mockPm2([entry(state)]);
      let scans = 0;
      const result = await runControl(action, {
        pm2,
        scanProcesses() { scans += 1; return []; },
      });
      assert.deepEqual(Object.keys(result), ['action', 'runtime']);
      assert.equal(result.action, action);
      assert.deepEqual(Object.keys(result.runtime), DTO_KEYS);
      const expected = [];
      if (action === 'stop' || ['waiting restart', 'errored'].includes(state)) expected.push(['stopProcessId', 17]);
      if (action !== 'stop') expected.push(['restartProcessId', { id: 17, env: {} }]);
      assert.deepEqual(mutations(pm2), expected);
      assert.equal(scans, action === 'stop' ? 0 : 1);
      assert.equal(result.runtime.state, action === 'stop' ? 'stopped' : 'online');
      assert.deepEqual(pm2.calls.at(-1), ['disconnect']);
    }
  }
});

test('missing registration starts only meridian from the root ecosystem', async () => {
  const pm2 = mockPm2([]);
  const result = await runControl('start', { pm2, scanProcesses: () => [] });
  assert.deepEqual(mutations(pm2), [['start', path.join(ROOT, 'ecosystem.config.cjs'), { only: 'meridian' }]]);
  assert.equal(result.action, 'start');
  assert.equal(result.runtime.running, true);
});

test('intentional stop remains stopped and does not restart, save, or dump', async () => {
  const pm2 = mockPm2();
  await runControl('stop', { pm2, scanProcesses() { assert.fail('stop must not scan'); } });
  const result = await runControl('status', { pm2 });
  assert.equal(result.state, 'stopped');
  assert.equal(result.running, false);
  assert.equal(result.managed, true);
  assert.deepEqual(mutations(pm2), [['stopProcessId', 17]]);
});

test('mutation success requires final ownership, stable id, and an expected actual state', async () => {
  for (const action of ['start', 'stop', 'restart']) {
    for (const [final, code] of [
      [[], 409], [[entry(), entry()], 409], [[entry('online', { pm_cwd: SECRET })], 409],
      [[{ ...entry(), pm_id: 99 }], 409],
      [[entry(action === 'stop' ? 'online' : 'stopped')], 503],
    ]) {
      const pm2 = mockPm2([entry(action === 'start' ? 'stopped' : 'online')]);
      const describe = pm2.describe;
      let reads = 0;
      pm2.describe = (name, callback) => {
        if (++reads === 1) describe(name, callback);
        else callback(null, final);
      };
      await rejectsCode(() => runControl(action, { pm2, scanProcesses: () => [] }), code);
      assert.deepEqual(pm2.calls.at(-1), ['disconnect']);
    }
  }
  for (const state of ['online', 'launching', 'waiting restart', 'errored']) {
    const pm2 = mockPm2([]);
    const start = pm2.start;
    pm2.start = (...args) => {
      start(...args);
      pm2.describe = (name, callback) => callback(null, [entry(state)]);
    };
    const result = await runControl('start', { pm2, scanProcesses: () => [] });
    assert.equal(result.runtime.state, state === 'waiting restart' ? 'restarting' : state);
  }
});

test('failed pre-restart stop cannot lead to a second live process', async () => {
  const pm2 = mockPm2([entry('waiting restart')]);
  pm2.Client.executeRemote = (method, id, callback) => {
    pm2.calls.push([method, id]);
    callback(null, { error: true, message: SECRET });
  };
  await rejectsCode(() => runControl('restart', { pm2, scanProcesses: () => [] }), 503);
  assert.deepEqual(mutations(pm2), [['stopProcessId', 17]]);
});

test('unsupported states refuse actions, including start on an already active agent', async () => {
  for (const [action, states] of [
    ['start', ['online', 'launching', 'waiting restart', 'stopping']],
    ['stop', ['stopped', 'errored', null]],
    ['restart', ['stopped', 'stopping', null]],
  ]) {
    for (const state of states) {
      const pm2 = mockPm2(state === null ? [] : [entry(state)]);
      await rejectsCode(() => runControl(action, {
        pm2, scanProcesses() { assert.fail('refused state must not scan'); },
      }), 409);
      assert.deepEqual(mutations(pm2), []);
      assert.deepEqual(pm2.calls.at(-1), ['disconnect']);
    }
  }
});

test('invalid, duplicate, and unowned registrations fail closed before every mutation', async () => {
  const invalidRegistries = [
    null, {}, [null], [entry(), entry()],
    [entry(), entry('stopped', { pm_cwd: SECRET })],
    [entry('online', { pm_cwd: SECRET })],
    [entry('online', { pm_exec_path: path.join(ROOT, 'dashboard', 'index.js') })],
    [entry('online', { pm_exec_path: 'index.js' })],
    [entry('online', { exec_mode: 'cluster_mode' })],
    [entry(SECRET)], [{ ...entry(), name: SECRET }],
    [{ ...entry(), pm_id: '17' }], [{ ...entry(), pm_id: -1 }],
    [{ ...entry(), pm2_env: null }], [{ ...entry(), pid: 0 }],
  ];
  for (const registry of invalidRegistries) {
    const status = await runControl('status', { pm2: mockPm2(registry) });
    assert.deepEqual(Object.keys(status), DTO_KEYS);
    assert.equal(status.running, null);
    assert.equal(status.state, 'unknown');
    assert.equal(status.managed, false);
    assert.equal(status.pid, null);
    assert.equal(typeof status.warning, 'string');
    assert.equal(JSON.stringify(status).includes(SECRET), false);
    for (const action of ['start', 'stop', 'restart']) {
      const pm2 = mockPm2(registry);
      await rejectsCode(() => runControl(action, {
        pm2, scanProcesses() { assert.fail('unowned registration must not scan'); },
      }), 409);
      assert.deepEqual(mutations(pm2), []);
    }
  }
});

test('outside live agents block both starts and restarts, but the managed pid is allowed', async () => {
  for (const [action, registry] of [
    ['start', []], ['start', [entry('stopped')]], ['start', [entry('errored')]],
    ['restart', [entry()]], ['restart', [entry('errored')]],
  ]) {
    const pm2 = mockPm2(registry);
    await rejectsCode(() => runControl(action, { pm2, scanProcesses: () => [321, 999] }), 409);
    assert.deepEqual(mutations(pm2), []);
  }
  const pm2 = mockPm2();
  await runControl('restart', { pm2, scanProcesses: () => [321] });
  assert.deepEqual(mutations(pm2), [['restartProcessId', { id: 17, env: {} }]]);
});

test('failed or invalid process scans never permit mutation', async () => {
  for (const scanProcesses of [
    () => { throw new Error(SECRET); }, () => null, () => [0], () => ['999'],
    async () => { throw new Error(SECRET); },
  ]) {
    const pm2 = mockPm2([]);
    await rejectsCode(() => runControl('start', { pm2, scanProcesses }), 503);
    assert.deepEqual(mutations(pm2), []);
    assert.deepEqual(pm2.calls.at(-1), ['disconnect']);
  }
});

test('PM2 callback failures are sanitized and always disconnect', async () => {
  for (const [method, action, registry] of [
    ['connect', 'status', [entry()]], ['describe', 'status', [entry()]],
    ['start', 'start', []], ['stopProcessId', 'stop', [entry()]], ['restartProcessId', 'restart', [entry()]],
  ]) {
    const pm2 = mockPm2(registry, { [method]: true });
    await rejectsCode(() => runControl(action, { pm2, scanProcesses: () => [] }), 503);
    assert.deepEqual(pm2.calls.at(-1), ['disconnect']);
  }
  const pm2 = mockPm2();
  pm2.connect = () => { throw new Error(SECRET); };
  await rejectsCode(() => runControl('status', { pm2 }), 503);
  assert.deepEqual(pm2.calls, [['pingDaemon'], ['disconnect']]);
  assert.equal((await runControl('status', { pm2: mockPm2([entry()], { disconnect: true }) })).running, true);
});

test('invalid actions are rejected without PM2 contact', async () => {
  for (const action of ['delete', 'meridian', 'start; env', '', undefined]) {
    const pm2 = mockPm2();
    await rejectsCode(() => runControl(action, { pm2 }), 400);
    assert.deepEqual(pm2.calls, []);
  }
});

test('PM2 loader resolves the configured binary and constructs a silent API instance', () => {
  for (const configured of [undefined, '/custom/bin/pm2']) {
    const calls = [];
    const instance = loadPm2({
      env: { MERIDIAN_PM2_BIN: configured, PM2_HOME: '/custom/pm2-home' },
      fsImpl: { realpathSync(file) { calls.push(file); return '/install/pm2/bin/pm2'; } },
      requireModule(file) {
        calls.push(file);
        return { custom: class { constructor(options) { this.options = options; } } };
      },
    });
    assert.deepEqual(calls, [configured || path.join(path.dirname(process.execPath), 'pm2'), '/install/pm2']);
    assert.deepEqual(instance.options, { pm2_home: '/custom/pm2-home', silent: true });
  }
});

function procFs(records) {
  const calls = [];
  return {
    calls,
    readdirSync(dir) { assert.equal(dir, '/proc'); return ['self', 'sys', ...Object.keys(records)]; },
    readFileSync(file, encoding) {
      calls.push(file);
      assert.equal(encoding, 'utf8');
      assert.match(file, /^\/proc\/\d+\/cmdline$/);
      const record = records[file.split('/')[2]];
      if (record.error) throw Object.assign(new Error(SECRET), { code: record.error });
      return record.cmdline === undefined ? `${record.argv.join('\0')}\0` : record.cmdline;
    },
    readlinkSync(file) {
      calls.push(file);
      assert.match(file, /^\/proc\/\d+\/(cwd|exe)$/);
      const record = records[file.split('/')[2]];
      if (record.linkError) throw Object.assign(new Error(SECRET), { code: record.linkError });
      return file.endsWith('/exe') ? (record.exe || '/usr/bin/node') : (record.cwd || ROOT);
    },
  };
}

test('/proc scan matches direct Node agents, not dashboard scripts or script arguments', () => {
  const script = path.join(ROOT, 'index.js');
  const fsImpl = procFs({
    101: { argv: ['node', 'index.js'] },
    102: { argv: ['/usr/bin/node', script], cwd: '/tmp' },
    103: { argv: ['node', '--require', 'bootstrap.cjs', '--', './index.js'] },
    104: { argv: ['node', '--env-file=.env', '--max-old-space-size', '4096', script] },
    105: { argv: ['nodejs', script], exe: '/usr/bin/nodejs (deleted)' },
    106: { argv: ['node', '--dns-result-order', 'ipv4first', script] },
    201: { argv: ['node', 'index.js'], cwd: path.join(ROOT, 'dashboard') },
    202: { argv: ['node', 'dashboard/index.js', script] },
    203: { argv: ['bash', script], exe: '/usr/bin/bash' },
    204: { argv: ['node', '-e', 'console.log(1)', script] },
    205: { argv: ['node', '--import', script, 'dashboard/index.js'] },
    206: { argv: ['node', '-r', script, 'dashboard/index.js'] },
    207: { argv: ['node', '-', script] },
    208: { argv: ['node', '--run', 'task', script] },
    209: { argv: ['unrelated'], linkError: 'EACCES' },
    210: { argv: [] },
    211: { error: 'ENOENT' },
    212: { argv: ['node', script], linkError: 'ESRCH' },
  });
  assert.deepEqual(scanLiveAgents({ fsImpl }), [101, 102, 103, 104, 105, 106]);
  assert.ok(fsImpl.calls.every(file => !file.endsWith('/environ')));
});

test('/proc scan recognizes exact PM2 collapsed Node titles with trailing NUL padding', () => {
  const title = `node ${path.join(ROOT, 'index.js')}`;
  const fsImpl = procFs({
    101: { cmdline: `${title}\0` },
    102: { cmdline: `${title}\0\0\0` },
    201: { cmdline: `${title}\0`, exe: '/usr/bin/bash' },
    202: { cmdline: `node ${path.join(ROOT, 'dashboard/index.js')}\0` },
    203: { cmdline: `${title} extra\0` },
    204: { cmdline: `${title}\0extra\0` },
    205: { cmdline: title },
    206: { cmdline: `${title}.other\0` },
  });
  assert.deepEqual(scanLiveAgents({ fsImpl }), [101, 102]);
  assert.ok(fsImpl.calls.includes('/proc/101/exe'));
  assert.ok(fsImpl.calls.includes('/proc/101/cwd'));
});

test('/proc permissions and enumeration errors fail closed without leaking errors', () => {
  for (const fsImpl of [
    procFs({ 101: { error: 'EACCES' } }),
    procFs({ 101: { argv: ['node', 'index.js'], linkError: 'EACCES' } }),
    { readdirSync() { throw new Error(SECRET); } },
  ]) {
    assert.throws(() => scanLiveAgents({ fsImpl }), error => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.message.includes(SECRET), false);
      return true;
    });
  }
});

test('/proc scan fails closed for ambiguous Node options instead of missing a live agent', () => {
  const fsImpl = procFs({
    101: { argv: ['node', '--unrecognized-option', 'operand', path.join(ROOT, 'index.js')] },
  });
  assert.throws(() => scanLiveAgents({ fsImpl }), error => error.statusCode === 503);
});

test('CLI emits one JSON payload and suppresses PM2 stream and console noise', async () => {
  const pm2 = mockPm2();
  const connect = pm2.connect;
  pm2.connect = callback => {
    console.log(`\u001b[31m${SECRET}\u001b[0m`);
    console.warn(SECRET);
    process.stdout.write(SECRET);
    process.stderr.write(SECRET);
    connect(callback);
  };
  const out = [];
  const err = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  const code = await runCli(['status'], {
    pm2, stdout: { write: chunk => out.push(chunk) }, stderr: { write: chunk => err.push(chunk) },
  });
  assert.equal(code, 0);
  assert.equal(process.stdout.write, originalOut);
  assert.equal(process.stderr.write, originalErr);
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0]).state, 'online');
  assert.equal(out[0].includes(SECRET), false);
  assert.deepEqual(err, []);
});

test('CLI errors use only generic stderr JSON with statusCode and a failure exit code', async () => {
  for (const [args, pm2, statusCode] of [
    [[], mockPm2(), 400], [['status', 'meridian'], mockPm2(), 400],
    [['delete'], mockPm2(), 400], [['status'], mockPm2([], { connect: true }), 503],
    [['start'], mockPm2(), 409],
  ]) {
    const out = [];
    const err = [];
    const code = await runCli(args, {
      pm2, stdout: { write: chunk => out.push(chunk) }, stderr: { write: chunk => err.push(chunk) },
    });
    assert.equal(code, 1);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    const result = JSON.parse(err[0]);
    assert.deepEqual(Object.keys(result), ['error', 'statusCode']);
    assert.equal(result.statusCode, statusCode);
    assert.equal(typeof result.error, 'string');
    assert.equal(err[0].includes(SECRET), false);
  }
});

test('CLI mutations acquire the same nonblocking kernel lock before self invocation', async () => {
  for (const action of ['start', 'stop', 'restart']) {
    const out = [];
    const err = [];
    const calls = [];
    const payload = `${JSON.stringify({ action, runtime: inspectRegistration([entry()]).runtime })}\n`;
    const code = await runMain([action], {
      env: { HOME: '/private/home', PM2_HOME: '/private/pm2', PATH: '/usr/bin', MERIDIAN_PM2_BIN: '/opt/pm2/bin/pm2', SECRET },
      fsImpl: { mkdirSync(...args) { calls.push(args); } },
      cli() { assert.fail('parent must not connect to PM2'); },
      stdout: { write: chunk => out.push(chunk) }, stderr: { write: chunk => err.push(chunk) },
      spawn(exe, args, options) {
        assert.equal(exe, '/usr/bin/flock');
        assert.deepEqual(args, ['-n', '-E', '75', '--no-fork', '/private/pm2/meridian-control.lock',
          process.execPath, path.join(ROOT, 'scripts/pm2-control.cjs'), '--locked', action]);
        assert.deepEqual(options, {
          env: { PM2_HOME: '/private/pm2', HOME: '/private/home', PATH: '/usr/bin', MERIDIAN_PM2_BIN: '/opt/pm2/bin/pm2' },
          stdio: ['ignore', 'pipe', 'pipe'], shell: false,
        });
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        process.nextTick(() => { child.stdout.write(payload); child.emit('close', 0); });
        return child;
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(calls, [['/private/pm2', { recursive: true, mode: 0o700 }]]);
    assert.deepEqual(out, [payload]);
    assert.deepEqual(err, []);
  }
});

test('CLI status and locked child do not reacquire a lock; invalid flags are rejected', async () => {
  for (const args of [['status'], ['--locked', 'start'], ['--locked', 'stop'], ['--locked', 'restart']]) {
    const env = {};
    const code = await runMain(args, {
      env, home: () => '/private/home',
      fsImpl: { mkdirSync() { assert.fail('must not create lock directory'); } },
      spawn() { assert.fail('must not spawn flock'); },
      cli(actions) { assert.deepEqual(actions, [args.at(-1)]); return 0; },
    });
    assert.equal(code, 0);
    assert.equal(env.PM2_HOME, '/private/home/.pm2');
  }
  for (const [args, pm2Home] of [
    [[], '/private'], [['start', 'meridian'], '/private'], [['--locked', 'status'], '/private'],
    [['--locked', 'restart', 'extra'], '/private'], [['delete'], '/private'], [['start'], 'relative'],
  ]) {
    const err = [];
    assert.equal(await runMain(args, {
      env: { PM2_HOME: pm2Home }, stderr: { write: chunk => err.push(chunk) },
      cli() { assert.fail('invalid action must not connect'); },
      spawn() { assert.fail('invalid action must not spawn'); },
    }), 1);
    assert.equal(JSON.parse(err[0]).statusCode, 400);
  }
});

test('CLI lock contention and spawn failures produce only sanitized error JSON', async () => {
  const canonical = `${JSON.stringify({ error: 'PM2 control refused: ownership, state, or live-process conflict.', statusCode: 409 })}\n`;
  for (const [exitCode, diagnostic, expected] of [
    [75, SECRET, 409], [64, SECRET, 503], [1, SECRET, 503], [1, canonical, 409], [null, SECRET, 503],
  ]) {
    const out = [];
    const err = [];
    assert.equal(await runMain(['start'], {
      env: { PM2_HOME: '/private/pm2' }, fsImpl: { mkdirSync() {} },
      stdout: { write: chunk => out.push(chunk) }, stderr: { write: chunk => err.push(chunk) },
      spawn() {
        if (exitCode === null) throw new Error(SECRET);
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        process.nextTick(() => { child.stderr.write(diagnostic); child.emit('close', exitCode); });
        return child;
      },
    }), 1);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.equal(JSON.parse(err[0]).statusCode, expected);
    assert.equal(err[0].includes(SECRET), false);
  }
});
