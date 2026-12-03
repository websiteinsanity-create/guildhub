'use strict';
// Remediation r8 item 13: one start-up wait for every test harness that spawns `node server.js` - the correction
// test/party-stress.test.js already had. A 20 s limit (the old 8-10 s limits failed under the parallel full suite), and
// on a timeout, an early exit or a spawn error the child is KILLED and its 'close' awaited before the promise rejects,
// so no orphan server keeps a port or the data directory busy. Listeners are removed once the start is decided, so a
// later stdout chunk or the server's normal exit cannot touch the harness any more.
//
//   const out = await waitForServer(proc, { timeoutMs, label })   resolves with the stdout seen so far
//   (callers parse the port from it when they started with PORT=0)

// r9 item 11: `failOn` (a RegExp, checked on stdout AND stderr) ends the wait at once with an error - e.g. /EADDRINUSE/:
// the server logs a failed listen as an uncaught exception and keeps running, which would otherwise mean a 20 s timeout.
function waitForServer(proc, { timeoutMs = 20000, match = 'running', label = 'server', failOn = null } = {}) {
  return new Promise((resolve, reject) => {
    let out = '', done = false;
    const closed = new Promise((r) => { if (proc.exitCode !== null || proc.signalCode !== null) r(); else proc.once('close', r); });
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.stdout.off('data', onData);
      if (proc.stderr) proc.stderr.off('data', onErr);
      proc.off('exit', onExit);
      proc.off('error', onError);
      if (!error) return resolve(out);
      try { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); } catch { /* already gone */ }
      closed.then(() => reject(error), () => reject(error));
    };
    const timer = setTimeout(() => finish(new Error(`${label} did not start within ${timeoutMs} ms` + (out ? ': ' + out.slice(-400) : ''))), timeoutMs);
    let err = '';
    function onData(d) { out += String(d); if (failOn && failOn.test(out)) return finish(Object.assign(new Error(`${label} start failed: ` + out.slice(-400)), { code: 'START_FAILED' })); if (out.includes(match)) finish(); }
    function onErr(d) { err += String(d); if (failOn && failOn.test(err)) finish(Object.assign(new Error(`${label} start failed: ` + err.slice(-400)), { code: 'START_FAILED' })); }
    function onExit(c) { finish(new Error(`${label} exited early: ${c} ` + out.slice(-400))); }
    function onError(e) { finish(e); }
    proc.stdout.on('data', onData);
    if (proc.stderr && failOn) proc.stderr.on('data', onErr);
    proc.once('exit', onExit);
    proc.once('error', onError);
  });
}

// RC2.3 (port allocation): a port chosen by the test and bound later by the child (free-port's probe is closed before
// the spawn; hand-rolled probes and random numbers alike) can be taken by another process in between - the child then
// logs EADDRINUSE and never serves (seen in voice-track-control.test.js). Two safe ways to start a test server:
//
// 1. startOnBoundPort(spawnChild): the child is started with PORT=0, so the OS picks the port AT BIND TIME (no window);
//    the bound port is read from the server's start line. Use it whenever the child does not need its URL in advance.
//      const { proc, port } = await startOnBoundPort(() => spawn(process.execPath, ['server.js'], { env: { ..., PORT: '0' } }))
// 2. startOnReservedPort(spawnChild): for a child that needs its own URL before it starts (PUBLIC_URL, e.g. the Discord
//    OAuth redirect). The existing bounded R9 approach (hf2-helpers.js, r9 item 11): a start that fails because the port
//    was taken (EADDRINUSE, watched on stdout and stderr) is repeated on a fresh port, at most `attempts` times. ANY other
//    start failure (early exit, timeout, other errors) is reported unchanged - this is not a generic retry.
//      const { proc, port } = await startOnReservedPort((port) => spawn(..., { env: { ..., PORT: String(port), PUBLIC_URL: `http://localhost:${port}` } }))
// The child's stdout and stderr must be pipes (stderr is needed to see EADDRINUSE). Output stays as before: stderr is
// forwarded to this process's stderr (what stdio 'inherit' did), stdout is drained silently; opts.output 'drain' drains
// both (for harnesses that collect stderr themselves).
function boundPort(out) {
  const m = /running on http:\/\/[^:\s]+:(\d+)/.exec(out);
  if (!m) throw new Error('the server start line names no port: ' + out.slice(-200));
  return Number(m[1]);
}
function forward(proc, output) {
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', output === 'drain' ? () => {} : (d) => process.stderr.write(d));
}
async function startOnBoundPort(spawnChild, { output, ...opts } = {}) {
  const proc = spawnChild();
  if (!proc.stdout || !proc.stderr) throw new Error('startOnBoundPort needs piped stdout and stderr');
  forward(proc, output);
  const out = await waitForServer(proc, { ...opts, failOn: /EADDRINUSE/ });
  return { proc, port: boundPort(out), out };
}
async function startOnReservedPort(spawnChild, { attempts = 5, freePort = require('../free-port'), output, ...opts } = {}) {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const proc = spawnChild(port);
    if (!proc.stdout || !proc.stderr) throw new Error('startOnReservedPort needs piped stdout and stderr');
    forward(proc, output);
    try {
      const out = await waitForServer(proc, { ...opts, failOn: /EADDRINUSE/ });
      return { proc, port, out, attempts: attempt };
    } catch (e) {
      if (e.code === 'START_FAILED' && /EADDRINUSE/.test(e.message) && attempt < attempts) continue;   // port lost: fresh port
      throw e;
    }
  }
}

module.exports = { waitForServer, boundPort, startOnBoundPort, startOnReservedPort };
