'use strict';
// RC2.3 (port allocation). voice-track-control.test.js lost its child server to EADDRINUSE in the RC2.2 matrix: the port
// came from free-port (a probe socket that is closed again before the child binds), so another process could take it in
// between. Every test starter now either binds PORT=0 (helpers/server-start.js startOnBoundPort: the OS picks the port at
// bind time) or, where PUBLIC_URL must name the port before the start, uses the bounded R9 approach (startOnReservedPort:
// only EADDRINUSE is repeated on a fresh port). These tests force the contention deterministically.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startOnBoundPort, startOnReservedPort } = require('./helpers/server-start');

const ROOT = path.join(__dirname, '..');
const hold = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, () => resolve(s)); });   // a port another process owns
const stopChild = async (proc) => { if (proc && proc.exitCode === null && proc.signalCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); } };
const guildHub = (dir, port, extra = {}) => spawn(process.execPath, ['server.js'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: String(port), DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1', ...extra },
});

test('reserved port lost to another process: the start is repeated on a fresh port and PUBLIC_URL follows it', { timeout: 60000 }, async () => {
  const blocker = await hold(), taken = blocker.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc23-port-'));
  const handed = [];
  let realFree = 0;
  const freePort = async () => { if (!handed.length) { handed.push(taken); return taken; } realFree++; const p = await require('./free-port')(); handed.push(p); return p; };
  let proc, base;
  try {
    ({ proc } = await startOnReservedPort((port) => { base = `http://localhost:${port}`; return guildHub(dir, port, { PUBLIC_URL: base, DISCORD_CLIENT_ID: '555', DISCORD_CLIENT_SECRET: 'shh', DISCORD_GUILD_ID: '111111111111111111' }); }, { freePort, output: 'drain' }));
    assert.equal(handed[0], taken, 'the first start was handed a port that was already taken');
    assert.equal(realFree, 1, 'exactly one further port was requested');
    assert.notEqual(handed[1], taken);
    assert.equal(base, `http://localhost:${handed[1]}`);
    assert.equal((await fetch(base + '/health')).status, 200, 'the server serves on the fresh port');
    const auth = await fetch(base + '/auth/discord', { redirect: 'manual' });
    const redirect = new URL(auth.headers.get('location')).searchParams.get('redirect_uri');
    assert.equal(redirect, `${base}/auth/discord/callback`, 'PUBLIC_URL (the OAuth redirect) names the fresh port');
  } finally { await stopChild(proc); blocker.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the reserved-port retry is bounded: a port that is always taken ends the start after 5 attempts with EADDRINUSE', { timeout: 120000 }, async () => {
  const blocker = await hold(), taken = blocker.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc23-port-'));
  let spawns = 0;
  try {
    await assert.rejects(startOnReservedPort((port) => { spawns++; return guildHub(dir, port); }, { freePort: async () => taken, output: 'drain' }),
      (e) => e.code === 'START_FAILED' && /EADDRINUSE/.test(e.message));
    assert.equal(spawns, 5, 'exactly 5 attempts, then the failure is reported');
  } finally { blocker.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('not a generic retry: a start that fails for any other reason is reported after the first attempt', { timeout: 60000 }, async () => {
  let spawns = 0;
  await assert.rejects(startOnReservedPort(() => { spawns++; return spawn(process.execPath, ['-e', "console.error('configuration error'); process.exit(3)"], { stdio: ['ignore', 'pipe', 'pipe'] }); }, { output: 'drain' }),
    (e) => /exited early: 3/.test(e.message));
  assert.equal(spawns, 1);
});

test('PORT=0: the child binds a port chosen by the OS at bind time; the reported port is the one it serves on', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc23-port-'));
  let proc;
  try {
    let port;
    ({ proc, port } = await startOnBoundPort(() => guildHub(dir, 0), { output: 'drain' }));
    assert.ok(Number.isInteger(port) && port > 0);
    assert.equal((await fetch(`http://localhost:${port}/health`)).status, 200);
  } finally { await stopChild(proc); fs.rmSync(dir, { recursive: true, force: true }); }
});

// Guard: no test starter may again hand a child server a port that was chosen (and released) before the spawn, except
// through the two approved mechanisms (startOnReservedPort and the earlier R9/R10 starters hf2-helpers.js and
// private-uploads.test.js, which repeat only on EADDRINUSE).
test('no test starter binds a pre-chosen port outside the approved mechanisms', () => {
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(c?js)$/.test(e.name)) files.push(p); } };
  walk(__dirname);
  const approved = new Set(['free-port.js', 'hf2-helpers.js', 'private-uploads.test.js', 'server-start.js', 'rc23-port-allocation.test.js', 'r9-harness-port.test.js']);
  const offenders = [];
  for (const f of files) {
    if (approved.has(path.basename(f))) continue;
    const src = fs.readFileSync(f, 'utf8');
    if (/require\(['"]\.\.?\/(?:\.\.\/)?free-port['"]\)/.test(src)) offenders.push(path.relative(ROOT, f) + ': free-port');
    if (/probe\.listen\(0/.test(src)) offenders.push(path.relative(ROOT, f) + ': probe-and-close');
    if (/PORT\s*:\s*String\(\s*\d{4,5}\s*\+\s*Math\.floor\(Math\.random|=\s*\d{4,5}\s*\+\s*Math\.floor\(Math\.random\(\)\s*\*\s*\d+\)/.test(src)) offenders.push(path.relative(ROOT, f) + ': random port');
  }
  assert.deepEqual(offenders, []);
});
