'use strict';
// S1 / Decision 19: maintenance.js unit tests - allows() matrix, emergency override rules (INS-032), restricted recovery,
// audit + append-only override log, process-local reset, and Q5: Safe Mode never comes from Discord availability.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMaintenance, KINDS, OVERRIDABLE } = require('../maintenance');

const ADMIN = '700000000000000001';
function make(code, extra = {}) {
  let sm = code ? { code, message: 'test' } : null;
  const audits = [];
  const m = createMaintenance({ privacyStatus: () => sm, audit: (...a) => audits.push(a), now: () => Date.parse('2026-11-25T20:00:00Z'), log: { warn() {}, error() {} }, ...extra });
  return { m, audits, set: (c) => { sm = c ? { code: c, message: 'test' } : null; } };
}

test('normal operation: every kind allowed, no Safe Mode', () => {
  const { m } = make(null);
  for (const k of KINDS) assert.equal(m.allows(k), true, k);
  assert.equal(m.allows('anything'), true);
  const st = m.state();
  assert.deepEqual([st.safeMode, st.code, st.restrictedRecovery, st.override, st.paused], [false, null, false, null, []]);
});

test('Safe Mode: every kind paused (unknown kinds too); restricted recovery for unreadable store/pepper and unknown codes', () => {
  for (const code of ['state-missing', 'pepper-missing', 'pepper-corrupt', 'pepper-mismatch', 'state-unsafe', 'state-corrupt', 'storage-error', 'privacy-store-unavailable', 'ledger-unavailable', 'something-new']) {
    const { m } = make(code);
    for (const k of KINDS) assert.equal(m.allows(k), false, `${code} ${k}`);
    assert.equal(m.state().restrictedRecovery, true, code);
    assert.deepEqual(m.state().paused, [...KINDS]);
    assert.throws(() => m.activateOverride({ adminKey: ADMIN, reason: 'Guild raid tonight, need reminders', confirm: true }), (e) => e.status === 409 && e.code === 'restricted-recovery', code);
    for (const k of KINDS) assert.equal(m.allows(k), false, 'still paused after the refused override');
  }
  for (const code of OVERRIDABLE) assert.equal(make(code).m.state().restrictedRecovery, false, code);
  assert.equal(make('state-rollback').m.allows('nonsense'), false);
});

test('override: requires Safe Mode, confirmation, a 10-500 character reason and an admin key; audited; process-local', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-mnt-'));
  try {
    const file = path.join(dir, 'maintenance-override.log');
    fs.writeFileSync(file, '{"previous":"line"}\n');
    assert.throws(() => make(null).m.activateOverride({ adminKey: ADMIN, reason: 'x'.repeat(20), confirm: true }), (e) => e.status === 409 && e.code === 'not-safe-mode');
    const { m, audits } = make('state-rollback', { overrideLogFile: file });
    const ok = { adminKey: ADMIN, reason: 'Raid night, reminders needed', confirm: true };
    assert.throws(() => m.activateOverride({ ...ok, confirm: 'true' }), (e) => e.status === 400 && e.code === 'confirmation-required');
    assert.throws(() => m.activateOverride({ ...ok, confirm: undefined }), (e) => e.status === 400);
    for (const reason of [undefined, '', '   short   ', 'x'.repeat(501), 42]) assert.throws(() => m.activateOverride({ ...ok, reason }), (e) => e.status === 400 && e.code === 'reason-required');
    assert.throws(() => m.activateOverride({ ...ok, adminKey: '' }), (e) => e.status === 403);
    assert.equal(audits.length, 0, 'nothing audited for refused attempts');
    for (const k of KINDS) assert.equal(m.allows(k), false);
    const st = m.activateOverride(ok);
    assert.equal(st.override.active, true);
    assert.equal(st.override.by, ADMIN);
    assert.equal(st.override.reason, 'Raid night, reminders needed');
    assert.equal(st.overrideEffective, true);
    assert.equal(st.logged, true);
    for (const k of KINDS) assert.equal(m.allows(k), true, k);
    assert.equal(m.allows('nonsense'), false, 'unknown kinds stay refused');
    assert.throws(() => m.activateOverride(ok), (e) => e.status === 409 && e.code === 'already-active');
    assert.equal(audits.length, 1);
    assert.equal(audits[0][1], 'maintenance.override.activate');
    assert.deepEqual(audits[0][0], { key: ADMIN, name: 'Administrator' });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines[0], '{"previous":"line"}', 'append-only: earlier lines untouched');
    assert.deepEqual(JSON.parse(lines[1]), { at: '2026-11-25T20:00:00.000Z', action: 'activate', adminKey: ADMIN, code: 'state-rollback', reason: 'Raid night, reminders needed', processLocal: true });
    // process-local: a new instance (= a restart) starts without an override
    const restarted = createMaintenance({ privacyStatus: () => ({ code: 'state-rollback' }), overrideLogFile: file });
    assert.equal(restarted.state().override, null);
    for (const k of KINDS) assert.equal(restarted.allows(k), false);
    // the state degrades to restricted recovery while the override is active -> jobs pause again
    const t = make('state-rollback'); t.m.activateOverride(ok); t.set('ledger-unavailable');
    for (const k of KINDS) assert.equal(t.m.allows(k), false);
    assert.equal(t.m.state().overrideEffective, false);
    // deactivate
    const st2 = m.deactivateOverride({ adminKey: ADMIN });
    assert.equal(st2.override, null);
    for (const k of KINDS) assert.equal(m.allows(k), false);
    assert.equal(audits[1][1], 'maintenance.override.deactivate');
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('override log not writable: the override is still audited and works; logged:false', () => {
  const { m, audits } = make('state-mismatch', { overrideLogFile: path.join(os.tmpdir(), 'gh-no-such-dir-' + process.pid, 'x', 'override.log') });
  const st = m.activateOverride({ adminKey: ADMIN, reason: 'Recovery in progress, keep attendance', confirm: true });
  assert.equal(st.logged, false);
  assert.equal(audits.length, 1);
  assert.equal(m.allows('attendance-write'), true);
});

test('Q5: Safe Mode is derived from the privacy store status only - a Discord outage never enters it', () => {
  // The only input is privacyStatus; there is no Discord input at all. A healthy store with a failing Discord stays normal.
  let discordUp = false;
  const m = createMaintenance({ privacyStatus: () => null, audit: () => {} });
  for (let i = 0; i < 3; i++) { discordUp = !discordUp; assert.equal(m.state().safeMode, false); for (const k of KINDS) assert.equal(m.allows(k), true); }
  assert.ok(createMaintenance.length <= 1);
  assert.throws(() => createMaintenance({}), TypeError, 'a status source is mandatory');
  // a throwing status source is treated as Safe Mode (fail closed), never as healthy
  const broken = createMaintenance({ privacyStatus: () => { throw new Error('x'); } });
  assert.equal(broken.state().safeMode, true);
  assert.equal(broken.allows('backup'), false);
  void discordUp;
});

test('scheduler diagnostics count held-back jobs per kind (no personal data)', () => {
  const { m } = make('state-missing');
  m.allows('discord-notify'); m.allows('discord-notify'); m.allows('backup'); m.noteTick();
  const st = m.state();
  assert.equal(st.scheduler.ticks, 1);
  assert.equal(st.scheduler.skipped['discord-notify'], 2);
  assert.equal(st.scheduler.skipped.backup, 1);
});
