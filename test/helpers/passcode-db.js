'use strict';
// Remediation r8 item 2 (owner decision P4 + K2): GET /api/export and POST /api/import are administrator-only, and
// passcode/demo sessions can never be administrators. Passcode-mode tests that used export+import only as a way to read
// or seed data (backdating joinedAt, editing a PIN time, ...) do that directly on the server's own db.json instead:
// stop the server (SIGTERM flushes the last save), edit db.json, start it again on the same DATA_DIR and port. The
// session secret lives in DATA_DIR (secret.txt), so existing passcode tokens stay valid across the restart.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const live = new Set();
process.on('exit', () => { for (const p of live) { try { p.kill('SIGKILL'); } catch { /* already gone */ } } });

// Starts `node server.js` and resolves once it is listening ({ proc, port }). Kills the child (and waits for it) if it
// does not start in time or exits early, so a failed start never leaves an orphan behind (helpers/server-start.js).
async function startProcess(env, { timeoutMs = 20000, stderr = 'inherit' } = {}) {
  const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', stderr] });
  live.add(proc);
  proc.on('exit', () => live.delete(proc));
  const out = await require('./server-start').waitForServer(proc, { timeoutMs });   // r8 item 13: kills + awaits on failure
  const m = /running on http:\/\/[^:]+:(\d+)/.exec(out);
  return { proc, port: Number(m && m[1]) };
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
    proc.kill('SIGTERM');
  });
}

// A passcode-mode server whose db.json the test can read and edit. `env` must contain DATA_DIR. Every start binds
// PORT=0 (the OS picks a free port, so a restart can never collide with another test's port); the current address is
// `h.base` / `h.port` - harnesses read it per request.
async function passcodeServer(env, opts = {}) {
  const e = { ...env, PORT: '0' };
  let { proc, port } = await startProcess(e, opts);
  const file = path.join(env.DATA_DIR, 'db.json');
  const restart = async () => { ({ proc, port } = await startProcess(e, opts)); };
  const h = {
    get proc() { return proc; },
    get port() { return port; },
    get base() { return `http://localhost:${port}`; },
    async stop() { await stopProcess(proc); },
    start: restart,
    // Current data as the server has it (stopped + flushed, then started again).
    async readDb() { await stopProcess(proc); const d = JSON.parse(fs.readFileSync(file, 'utf8')); await restart(); return d; },
    // r8 item 11: an operator-issued one-time SupportAI code (server stopped meanwhile).
    async supportCode() { await stopProcess(proc); try { return await operatorSupportCode(env.DATA_DIR); } finally { await restart(); } },
    // Edit the data while the server is stopped; the restarted server loads (and migrates) it like any start.
    async editDb(fn) { await stopProcess(proc); const d = JSON.parse(fs.readFileSync(file, 'utf8')); await fn(d); fs.writeFileSync(file, JSON.stringify(d)); await restart(); return d; },
  };
  return h;
}

// r8 item 11 (P3 + K2): SupportAI code generation is administrator-only and passcode sessions are never administrators,
// so a passcode-mode test cannot ask the app for a support code. Tests that exercise the SUPPORT SESSION itself issue the
// code the way an operator would with the server stopped: through the same ledger-backed support-grants module the server
// uses (never through any HTTP backdoor). The caller stops and restarts the server around it.
async function operatorSupportCode(dataDir) {
  const { openLedger } = require(path.join(ROOT, 'security-ledger'));
  const ledger = openLedger({ dir: path.join(dataDir, 'security-ledger'), binding: path.join(dataDir, 'security-ledger-binding.json'), log: { warn() {}, log() {}, error() {} } });
  try {
    const grants = require(path.join(ROOT, 'support-grants'))(path.join(dataDir, 'support-grants.json'), () => Date.now(), { ledger });
    return (await grants.generate()).code;
  } finally { ledger.close(); }
}

module.exports = { passcodeServer, startProcess, stopProcess, operatorSupportCode };
