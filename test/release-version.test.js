'use strict';
// Release 1.47.0: every place that identifies the GuildHub release reports the same version, which comes from
// package.json alone (server.js `pkg.version`). Also pins that backup compatibility is keyed on the storage format
// (`_guildhubBackup.formatVersion`), never on the application version, so Hotfix 5 / RC exports stay importable.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startOnBoundPort } = require('./helpers/server-start');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

test('release metadata: package.json, package-lock.json, Dockerfile label and compose image tag carry one version', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'a plain release version, no pre-release suffix');
  assert.equal(lock.version, pkg.version, 'package-lock.json version');
  assert.equal(lock.packages[''].version, pkg.version, 'package-lock.json root package version');
  const docker = read('Dockerfile');
  assert.equal((docker.match(/org\.opencontainers\.image\.version="([^"]+)"/) || [])[1], pkg.version, 'Dockerfile OCI version label');
  assert.equal((docker.match(/org\.opencontainers\.image\.title="([^"]+)"/) || [])[1], 'guild-hall');
  const image = (read('docker-compose.yml').match(/^\s*image:\s*(guild-hall:\S+)/m) || [])[1];
  assert.equal(image, `guild-hall:${pkg.version}`, 'docker-compose.yml builds and tags the release image');
  assert.match(read('scripts/build-release.py'), /version=json\.loads\(\(ROOT\/'package\.json'\)\.read_text\(\)\)\['version'\]/, 'release packaging takes the version from package.json');
});

test('every runtime version report is wired to package.json (config, diagnostics, export, tickets)', () => {
  const server = read('server.js');
  assert.match(server, /^const pkg = require\('\.\/package\.json'\);/m);
  assert.match(server, /route\('GET', '\/api\/config', \(\) => \(\{ \.\.\.config, version: pkg\.version,/);
  assert.match(server, /backup\.exportDatabase\(db, pkg\.version\)/);
  assert.match(server, /diagnostics\.snapshot\(db,pkg\.version\)/);
  assert.match(server, /ticketCenter\(\{[^}]*version: pkg\.version/);
  assert.match(read('server-tickets.js'), /guildhubVersion: version,/);
  // the browser shows S.cfg.version (= /api/config) in the footer and on the Administration overview
  assert.match(read('public/app.js'), /Version: \$\{esc\(S\.cfg\.version \|\| '\?'\)\}/);
  assert.match(read('public/administration-ui.js'), /\['GuildHub','◈',S\.cfg\?\.version\]/);
  // no hard-coded release version in production code
  for (const f of ['server.js', 'public/app.js', 'public/administration-ui.js', 'public/diagnostics.js', 'server-tickets.js', 'backup.js']) {
    assert.doesNotMatch(read(f), new RegExp(pkg.version.replace(/\./g, '\\.')), `${f} does not hard-code the version`);
  }
});

test('backup export carries the release version; compatibility is decided by formatVersion only', () => {
  const backup = require(path.join(ROOT, 'backup.js'));
  const db = { nextId: 1, members: [], events: [], points: [], settings: {}, users: {} };
  const out = backup.exportDatabase(db, pkg.version);
  assert.deepEqual(out._guildhubBackup, { formatVersion: 1, applicationVersion: pkg.version });
  backup.validate(JSON.parse(JSON.stringify(out)));
  for (const older of ['1.46.2-hotfix.5.rc.4', '1.46.2']) {
    const old = { ...JSON.parse(JSON.stringify(out)), _guildhubBackup: { formatVersion: 1, applicationVersion: older } };
    assert.doesNotThrow(() => backup.validate(old), `a ${older} export stays importable`);
  }
  const { _guildhubBackup, ...raw } = JSON.parse(JSON.stringify(out));
  assert.doesNotThrow(() => backup.validate(raw), 'a raw export without backup metadata stays importable');
  assert.throws(() => backup.validate({ ...raw, _guildhubBackup: { formatVersion: 2, applicationVersion: pkg.version } }), /unsupported format version/);
});

test('the running server reports the release version (/api/config, Admin diagnostics)', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-version-'));
  let proc;
  try {
    let port;
    ({ proc, port } = await startOnBoundPort(() => spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: '0', DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1' } }), { output: 'drain' }));
    const base = `http://localhost:${port}`;
    assert.equal((await (await fetch(base + '/api/config')).json()).version, pkg.version, '/api/config');
    const token = (await (await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Boss', passcode: 'o1' }) })).json()).token;
    const diag = await fetch(base + '/api/admin/diagnostics', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(diag.status, 200);
    assert.equal((await diag.json()).version, pkg.version, 'Admin diagnostics');
  } finally {
    if (proc && proc.exitCode === null && proc.signalCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
