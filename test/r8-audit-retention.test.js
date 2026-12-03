'use strict';
// Remediation r8, item 7 (K3, Decision 18 "minimized audit logs 90 days"): db.auditLog entries older than
// retention.get('auditLogs') days (30-180, default 90) are removed by a scheduler job of kind 'erasure-job' (paused in
// Safe Mode); the same applies to S1's emergency-override log (DATA_DIR/maintenance-override.log). The pruning is
// itself audited, with counts only (no names).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pruneAuditLog, pruneOverrideLog, DAY } = require('../audit-retention');
const { startGuild, poll } = require('./hf2-helpers');

const NOW = Date.parse('2026-11-27T12:00:00Z');
const at = (days) => new Date(NOW - days * DAY).toISOString();
const entry = (id, days, name = 'Somebody Named') => ({ id, at: at(days), byKey: '', byName: name, action: 'member.update', targetType: 'member', targetId: String(id), targetName: name, description: name + ' changed something.', before: null, after: null });

test('r8 item 7 (unit): bounds - strictly older than the window is removed, the cutoff itself and undatable entries are kept', () => {
  const db = { auditLog: [entry(1, 31), entry(2, 30), entry(3, 29), { ...entry(4, 0), at: 'not a date' }, entry(5, 200)] };
  assert.equal(pruneAuditLog(db, { days: 30, now: NOW }), 2);
  assert.deepEqual(db.auditLog.map((e) => e.id), [2, 3, 4]);
  assert.equal(pruneAuditLog(db, { days: 30, now: NOW }), 0, 'idempotent');
  assert.throws(() => pruneAuditLog(db, { days: 0, now: NOW }), /whole number/);
  assert.equal(pruneAuditLog({}, { days: 90, now: NOW }), 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-auditret-'));
  try {
    const f = path.join(dir, 'maintenance-override.log');
    assert.equal(pruneOverrideLog(f, { days: 90, now: NOW }), 0, 'missing file');
    fs.writeFileSync(f, [{ at: at(91), action: 'activate', adminKey: '1'.repeat(18), reason: 'old reason text' }, { at: at(5), action: 'deactivate' }].map((x) => JSON.stringify(x)).join('\n') + '\nbroken line\n', { mode: 0o600 });
    assert.equal(pruneOverrideLog(f, { days: 90, now: NOW }), 1);
    const left = fs.readFileSync(f, 'utf8');
    assert.ok(!left.includes('old reason text') && left.includes('deactivate') && left.includes('broken line'));
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const GUILD = '111111111111111111';
const ADMIN = '780000000000000001', SPARE = '780000000000000002';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString() });
const dayAgo = (d) => new Date(Date.now() - d * DAY).toISOString();
const old = (id, d) => ({ id, at: dayAgo(d), byKey: '', byName: 'Oldname Person', action: 'member.update', targetType: 'member', targetId: String(id), targetName: 'Oldname Person', description: 'Oldname Person did something.', before: null, after: null });
const seed = () => ({ nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [SPARE]: user(SPARE, 'Spare') }, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} },
  auditLog: [old(1, 200), old(2, 95), old(3, 40), old(4, 1)] });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));

test('r8 item 7 (e2e): default 90 days, a changed setting applies, the override log is pruned too, the pruning is audited without names', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'ar'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: ADMIN, SCHEDULER_INTERVAL_MS: '150', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const logFile = path.join(g.dir, 'maintenance-override.log');
    fs.writeFileSync(logFile, JSON.stringify({ at: dayAgo(100), action: 'activate', adminKey: ADMIN, reason: 'Ancient override reason' }) + '\n' + JSON.stringify({ at: dayAgo(2), action: 'deactivate', adminKey: ADMIN }) + '\n', { mode: 0o600 });
    const admin = await g.login(ADMIN);
    const r = await poll(async () => { const d = readDb(g); return { ok: !d.auditLog.some((e) => e.id === 1 || e.id === 2), d }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(r.ok, 'entries older than 90 days removed: ' + JSON.stringify(r.d.auditLog.map((e) => [e.id, e.at])));
    assert.ok(r.d.auditLog.some((e) => e.id === 3) && r.d.auditLog.some((e) => e.id === 4), '40-day and 1-day entries kept (default 90)');
    const pr = r.d.auditLog.filter((e) => e.action === 'privacy.retention.audit-prune');
    assert.ok(pr.length >= 1, 'the pruning is audited');
    assert.ok(!JSON.stringify(pr).includes('Oldname') && !JSON.stringify(pr).includes(ADMIN), 'prune audit carries counts only');
    assert.ok(await poll(async () => ({ ok: !fs.readFileSync(logFile, 'utf8').includes('Ancient override reason') })), 'override log pruned');
    assert.ok(fs.readFileSync(logFile, 'utf8').includes('deactivate'), 'recent override log lines kept');
    // a shorter (in-bounds) setting applies at the next pass; out-of-bounds values are refused by the setting itself
    assert.equal((await g.api('PUT', '/api/admin/retention', { cookie: admin, body: { values: { auditLogs: 29 } } })).status, 400, 'K3 lower bound');
    assert.equal((await g.api('PUT', '/api/admin/retention', { cookie: admin, body: { values: { auditLogs: 30 } } })).status, 200);
    const r2 = await poll(async () => { const d = readDb(g); return { ok: !d.auditLog.some((e) => e.id === 3), d }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(r2.ok, '40-day entry removed with a 30-day setting');
    assert.ok(r2.d.auditLog.some((e) => e.id === 4));
  } finally { await g.close(); }
});

test('r8 item 7 (e2e): audit-log pruning is an erasure job and pauses in Safe Mode', { timeout: 120000 }, async () => {
  const s = seed(); s.auditLog = [];
  const g = await startGuild({ seed: s, secret: 'as'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: ADMIN, SCHEDULER_INTERVAL_MS: '150', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    let admin = await g.login(ADMIN);
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: admin, body: { basis: 'other', reviewed: true, ownerKey: SPARE } })).status, 200);   // first store commit
    const state = path.join(g.dir, 'security-ledger', 'privacy-state.json');
    await poll(async () => ({ ok: fs.existsSync(state) }));
    await g.stop();
    fs.rmSync(state);                                                             // Safe Mode (state-missing)
    const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.auditLog.push(old(901, 200));
    fs.writeFileSync(f, JSON.stringify(d));
    await g.start();
    admin = await g.login(ADMIN);
    const t0 = (await g.api('GET', '/api/admin/maintenance', { cookie: admin })).json;
    assert.equal(t0.safeMode, true);
    const r = await poll(async () => { const x = (await g.api('GET', '/api/admin/maintenance', { cookie: admin })).json; return { ok: x.scheduler.ticks >= t0.scheduler.ticks + 4 && x.scheduler.skipped['erasure-job'] > t0.scheduler.skipped['erasure-job'], x }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(r.ok, 'scheduler passes ran and held the erasure job back: ' + JSON.stringify(r.x && r.x.scheduler));
    assert.ok(readDb(g).auditLog.some((e) => e.id === 901), 'nothing pruned in Safe Mode');
  } finally { await g.close(); }
});
