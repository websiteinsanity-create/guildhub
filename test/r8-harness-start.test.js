'use strict';
// Remediation r8, item 13: test harnesses that spawn `node server.js` used an 8-10 s start limit and never killed the child
// on a timeout or an early exit (an orphan server kept its port and data folder; a hung start could block the runner).
// (1) The shared helper test/helpers/server-start.js: 20 s default, the child is killed and its close awaited before the
//     start is reported as failed, listeners are removed afterwards.
// (2) Every harness that spawns server.js uses it (test/party-stress.test.js carries the same correction inline).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

test('r8 item 13 (unit): a start that times out or exits early kills the child before it is reported; success resolves with the output', async () => {
  const { waitForServer } = require('./helpers/server-start');
  const hang = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await assert.rejects(waitForServer(hang, { timeoutMs: 300 }), /did not start within 300 ms/);
  assert.ok(hang.exitCode !== null || hang.signalCode !== null, 'the hanging child is gone when the failure is reported');
  const early = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await assert.rejects(waitForServer(early, { timeoutMs: 5000 }), /exited early: 3/);
  const ok = spawn(process.execPath, ['-e', "console.log('Guild Hall running on http://localhost:1234'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const out = await waitForServer(ok, { timeoutMs: 5000 });
    assert.match(out, /running on http:\/\/localhost:1234/);
    assert.equal(ok.stdout.listenerCount('data'), 0, 'no listener left behind');
    assert.equal(ok.listenerCount('exit'), 0);
  } finally { ok.kill('SIGKILL'); }
});

test('r8 item 13 (harnesses): every test harness that spawns server.js uses the 20 s / kill-on-failure start', () => {
  const dir = __dirname;
  const files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f)), ...fs.readdirSync(path.join(dir, 'helpers')).map((f) => path.join(dir, 'helpers', f))];
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (!/spawn\(\s*process\.execPath/.test(src) || !/server\.js/.test(src) || path.basename(f) === 'r8-harness-start.test.js') continue;
    const name = path.relative(dir, f);
    const shortStart = /setTimeout\(\s*\(\)\s*=>\s*(?:reject|finish)\([^;]*?\),\s*(?:8000|10000)\s*\)/.test(src);
    // RC2.3: startOnBoundPort / startOnReservedPort (port allocation) are the same corrected start - asserted below.
    const usesHelper = /waitForServer\(|startOnBoundPort\(|startOnReservedPort\(/.test(src);
    const reference = name === 'party-stress.test.js' && /finish\(new Error\('server did not start'\)\),\s*20000/.test(src) && /await stop\(\)/.test(src);
    if (shortStart || !(usesHelper || reference)) bad.push(name);
  }
  assert.deepEqual(bad, [], 'harnesses without the corrected start: ' + bad.join(', '));
  // RC2.3: both port-allocation helpers start every child through waitForServer (20 s limit, child killed on failure).
  const helper = fs.readFileSync(path.join(dir, 'helpers', 'server-start.js'), 'utf8');
  for (const fn of ['startOnBoundPort', 'startOnReservedPort']) {
    const body = helper.slice(helper.indexOf('async function ' + fn), helper.indexOf('\n}\n', helper.indexOf('async function ' + fn)));
    assert.match(body, /await waitForServer\(proc, /, fn + ' uses the corrected start');
  }
});
