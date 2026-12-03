'use strict';
// S1 / Decision 18, K3: retention-settings.js (bounds, defaults, validation, audit without personal data) and the
// deadline rule (fixed at lock time; a change applies to new locks only and never resurrects erased data).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRetentionSettings, BOUNDS } = require('../retention-settings');
const { harness, P, Q, DAY } = require('./helpers/privacy-fixture');

const K3 = { memberData: [1, 14, 30], officerAttribution: [1, 14, 30], unreviewedAttachments: [1, 14, 30], appBackups: [7, 30, 90], auditLogs: [30, 90, 180] };
function make(settings = {}) {
  const db = { settings };
  const audits = []; let saves = 0;
  const r = createRetentionSettings({ getDb: () => db, save: () => { saves++; }, audit: (...a) => audits.push(a) });
  return { r, db, audits, saves: () => saves };
}

test('K3 bounds and defaults exactly; policy-managed categories are not settable', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(BOUNDS).map(([k, b]) => [k, [b.min, b.default, b.max]])), K3);
  const { r } = make();
  for (const [k, [min, def, max]] of Object.entries(K3)) { assert.equal(r.get(k), def); assert.deepEqual(r.all()[k], { days: def, min, max, default: def }); }
  assert.deepEqual(Object.keys(r.policyManaged()).sort(), ['activeBans', 'technicalTickets', 'tombstones']);
  for (const k of ['activeBans', 'tombstones', 'technicalTickets', '__proto__', 'constructor', 'toString', '']) {
    assert.throws(() => r.set(k, 14, { actorKey: 'a' }), (e) => e.status === 400, k);
    assert.throws(() => r.get(k), (e) => e.status === 400, k);
  }
});

test('server-side validation: integers within bounds only (min/max inclusive)', () => {
  const { r } = make();
  for (const [k, [min, , max]] of Object.entries(K3)) {
    for (const bad of [min - 1, max + 1, 1.5, NaN, Infinity, -1, null, undefined, '', ' ', '1e1', '0x10', '14 days', [14], { d: 14 }, true])
      assert.throws(() => r.set(k, bad, { actorKey: 'a' }), (e) => e.status === 400, `${k} ${String(bad)}`);
    assert.equal(r.set(k, min, { actorKey: 'a' }).new, min);
    assert.equal(r.set(k, String(max), { actorKey: 'a' }).new, max);
  }
});

test('corrupt or out-of-range stored values read as the default (always within bounds)', () => {
  const { r } = make({ retention: { memberData: 999, officerAttribution: '7', unreviewedAttachments: -3, appBackups: 3.5, auditLogs: 120 } });
  assert.deepEqual(Object.fromEntries(Object.keys(K3).map((k) => [k, r.get(k)])), { memberData: 14, officerAttribution: 14, unreviewedAttachments: 14, appBackups: 30, auditLogs: 120 });
  for (const bad of [null, 'x', [], 42]) assert.equal(make({ retention: bad }).r.get('memberData'), 14);
  assert.equal(createRetentionSettings({ getDb: () => ({}) }).get('auditLogs'), 90, 'no settings object at all');
});

test('a change is stored in db.settings.retention and audited with old, new and the admin key only', () => {
  const { r, db, audits, saves } = make();
  const out = r.set('memberData', 7, { actorKey: '700000000000000001' });
  assert.deepEqual(out, { old: 14, new: 7, changed: true });
  assert.deepEqual(db.settings.retention, { memberData: 7 });
  assert.equal(saves(), 1);
  assert.equal(audits.length, 1);
  const [actor, action, target, text, before, after] = audits[0];
  assert.deepEqual(actor, { key: '700000000000000001', name: 'Administrator' }, 'no display name of the admin');
  assert.equal(action, 'privacy.retention.change');
  assert.deepEqual(target, { type: 'settings', id: 'memberData', name: 'Retention settings' });
  assert.match(text, /from 14 to 7 days/);
  assert.deepEqual([before, after], [{ memberData: 14 }, { memberData: 7 }]);
  assert.deepEqual(r.set('memberData', 7, { actorKey: 'x' }), { old: 7, new: 7, changed: false });
  assert.equal(audits.length, 1, 'no-op change is not audited');
});

test('deadlines are fixed at lock time: a change applies to new locks only, never restarts or extends a stored deadline', async () => {
  const db = require('./helpers/privacy-fixture').fixtureDb();
  const retention = createRetentionSettings({ getDb: () => db, save: () => {} });
  const h = harness({ db, retention });
  const lockP = h.lc.lockAccount(P, { reason: 'departure' });
  assert.equal(lockP.lock.eraseAfter - lockP.lock.lockedAt, 14 * DAY, 'default 14 days');
  h.advance(DAY);
  retention.set('memberData', 30, { actorKey: 'a' });                       // increase
  assert.equal(h.lc.lockAccount(P, { reason: 'departure' }).lock.eraseAfter, lockP.lock.eraseAfter, 'existing deadline not extended');
  const lockQ = h.lc.lockAccount(Q, { reason: 'departure' });
  assert.equal(lockQ.lock.eraseAfter - lockQ.lock.lockedAt, 30 * DAY, 'new lock uses the new value');
  retention.set('memberData', 1, { actorKey: 'a' });                        // decrease
  const ref = h.store.ref(P);
  assert.equal(h.store.lockOf(ref).eraseAfter, lockP.lock.eraseAfter, 'existing deadline not shortened either');
  // expiry: P is erased at the original deadline; raising the period afterwards does not bring anything back
  h.advance(13 * DAY + 1);
  await h.lc.tick();
  assert.equal(h.lc.accessState(P), 'erased');
  retention.set('memberData', 30, { actorKey: 'a' });
  await h.lc.tick();
  assert.equal(h.lc.accessState(P), 'erased', 'increasing a period never resurrects erased data');
  assert.equal(h.lc.accessState(Q), 'locked', 'Q keeps its own 30-day deadline');
});
