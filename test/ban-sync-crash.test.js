'use strict';
// GH-X02 (INS-022): a durable Discord ban and its follow-up operations must not separate on interruption.
// Fault injection on the REAL privacy-store.js over a real Security Ledger: a crash after each step of a detected ban
// (store commit phases, session revocation, revocation record, hiding data, save, hooks), then a restart (memory lost,
// last durable db.json back, store reopened). After every crash point: the account is refused, every session issued
// before the ban is refused, the erase deadline is set and fixed, and the next tick completes the remaining steps.
// One end-to-end check uses the real server: a ban committed while nothing else ran still refuses the old cookie.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { openLedger } = require('../security-ledger');
const { extract } = require('../security-state');
const { openPrivacyStore } = require('../privacy-store');
const { createPrivacyLifecycle } = require('../privacy-lifecycle');
const { P, Q, O, T0, DAY, fixtureDb } = require('./helpers/privacy-fixture');

const quiet = { error() {}, warn() {}, log() {} };
const init = () => ({ policy: extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } });

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-x02-')), dir = path.join(root, 'ledger');
  fs.mkdirSync(dir, { mode: 0o700 });
  let t = T0, ledger = null;
  const w = { db: fixtureDb(), disk: null, revoked: [], auth: [], faults: {}, now: () => t, advance: (ms) => { t += ms; } };
  w.db.users[P].role = 'officer';                                    // so the authorizationChanged step exists
  w.disk = JSON.stringify(w.db);
  const fault = (name) => { if (w.faults[name]) { delete w.faults[name]; throw Object.assign(new Error('crash ' + name), { injected: true }); } };
  w.openStore = (phaseFault) => {
    if (ledger) ledger.close();
    ledger = openLedger({ dir, binding: path.join(root, 'binding.json'), initial: init(), allowBootstrap: true });
    const inner = openPrivacyStore({ dir, ledger, now: w.now, log: quiet, fault: phaseFault || (() => {}) });
    const s = {};
    for (const m of Object.keys(inner)) s[m] = (...a) => { const r = inner[m](...a); fault('after:' + m); return r; };   // crash AFTER the call returned
    return s;
  };
  w.make = (store) => createPrivacyLifecycle({
    getDb: () => w.db, save: () => { fault('save'); w.disk = JSON.stringify(w.db); }, saveNow: async () => { w.disk = JSON.stringify(w.db); }, store,
    hooks: { identityErased: [], authorizationChanged: [(p) => { w.auth.push(p); fault('hook'); }] },
    revokeUserSessions: (k, why) => { fault('revoke'); w.revoked.push([k, why]); }, audit: () => {}, now: w.now, log: quiet,
    retention: { get: () => 14 }, journalFile: path.join(root, 'privacy-journal.json'),
    isOfficerKey: (k) => !!(w.db.users[k] && w.db.users[k].role === 'officer'),
  });
  w.restart = () => { w.db = JSON.parse(w.disk); const store = w.openStore(); return { store, lc: w.make(store) }; };
  w.clean = () => { if (ledger) ledger.close(); fs.rmSync(root, { recursive: true, force: true }); };
  return w;
}

// After a restart: refused everywhere, deadline fixed, old sessions invalid; tick finishes the follow-up steps.
async function assertEnforced(w, lc, store, iatBefore, lockedAtExpected) {
  const ref = store.ref(P);
  assert.equal(lc.accessState(P), 'banned', 'account refused');
  assert.equal(lc.sessionAllowed(P, iatBefore), false, 'old session refused');
  assert.equal(lc.sessionAllowed(P, w.now() + 1000), false, 'no new session either');
  assert.match(lc.loginGate(P, { inGuild: true, role: 'member' }).refuse, /cannot sign in/);
  assert.equal(lc.eligibility(P), 'ineligible');
  const lock = store.lockOf(ref);
  assert.ok(lock && lock.reason === 'ban', 'durable ban lock');
  assert.equal(lock.eraseAfter, lock.lockedAt + 14 * DAY, 'erase deadline set at lock time');
  if (lockedAtExpected !== undefined) assert.equal(lock.lockedAt, lockedAtExpected);
  assert.ok(store.ban(ref), 'ban entry');
  w.advance(60e3);
  const rep = await lc.tick();
  assert.equal(rep.failed, 0);
  assert.equal(store.lockOf(ref).eraseAfter, lock.eraseAfter, 'tick never moves the deadline');
  assert.ok(store.lockOf(ref).revokedAt !== null, 'revocation recorded');
  assert.ok(w.revoked.some(([k]) => k === P), 'sessions revoked (ledger) at least once');
  assert.ok(w.db.members.filter((m) => m.owner === P).every((m) => !m.active), 'data hidden from normal processing');
  assert.equal(w.db.loot.find((l) => l.id === 60).memberId, 10, 'loot qualification preserved while locked');
  // expiry: erased, ban kept, tombstone 'ban'
  w.advance(14 * DAY);
  await lc.tick();
  assert.ok(!w.db.users[P] && !w.db.members.some((m) => m.owner === P), 'erased at the deadline');
  assert.ok(store.ban(ref)); assert.equal(store.tombstone(ref).reason, 'ban'); assert.equal(store.lockOf(ref), null);
  assert.equal(lc.accessState(P), 'banned');
}

const STEP_CRASHES = [
  ['after the ban+lock commit (before revocation)', { 'after:banAndLock': true }],
  ['during session revocation', { revoke: true }],
  ['after revocation, before it is recorded', { 'after:markLockRevoked': true }],
  ['while saving the hidden characters', { save: true }],
  ['in an authorizationChanged subscriber', { hook: true }],
];
for (const [label, faults] of STEP_CRASHES) {
  test(`GH-X02: crash ${label} -> after restart refused, old session invalid, deadline set; tick completes`, async () => {
    const w = world();
    try {
      let store = w.openStore();
      let lc = w.make(store);
      const iatBefore = w.now() - 5000;
      assert.equal(lc.sessionAllowed(P, iatBefore), true, 'precondition: the session is valid before the ban');
      Object.assign(w.faults, faults);
      const lockedAt = w.now();
      let threw = false;
      try { lc.applyDiscordBan(P); } catch (e) { threw = !!e.injected; if (!e.injected) throw e; }
      if (!faults.hook) assert.equal(threw, true, 'the injected crash happened');
      assert.equal(lc.accessState(P), 'banned', 'refused from the commit on, before any follow-up step');
      assert.equal(lc.sessionAllowed(P, iatBefore), false);
      ({ store, lc } = w.restart());
      await assertEnforced(w, lc, store, iatBefore, lockedAt);
    } finally { w.clean(); }
  });
}

for (const phase of ['afterNext', 'afterAnchor', 'afterRename']) {
  test(`GH-X02: crash inside the ban commit (${phase}) -> either nothing was acknowledged (retry bans) or the ban is fully enforced`, async () => {
    const w = world();
    try {
      let store = w.openStore((p) => { if (p === phase) throw Object.assign(new Error('crash ' + p), { injected: true }); });
      let lc = w.make(store);
      const iatBefore = w.now() - 5000;
      assert.throws(() => lc.applyDiscordBan(P), /crash/);
      ({ store, lc } = w.restart());
      if (phase === 'afterNext') {
        assert.equal(lc.accessState(P), 'active', 'a commit without its anchor never happened (nothing was acknowledged)');
        lc.applyDiscordBan(P);                                         // the next reconciliation pass sees the ban again
      }
      await assertEnforced(w, lc, store, iatBefore);
    } finally { w.clean(); }
  });
}

test('GH-X02: a repeated sync of the same ban is idempotent (one lock, deadline unchanged, revocation not repeated)', async () => {
  const w = world();
  try {
    const store = w.openStore(); const lc = w.make(store);
    const a = lc.applyDiscordBan(P);
    const l1 = store.lockOf(store.ref(P));
    w.advance(DAY);
    const b = lc.applyDiscordBan(P);
    assert.equal(a.created, true); assert.equal(b.created, false);
    assert.deepEqual(store.lockOf(store.ref(P)), l1);
    assert.equal(w.revoked.filter(([k]) => k === P).length, 1);
    assert.equal(w.auth.filter((x) => x.key === P).length, 1, 'officer loss emitted once');
    assert.deepEqual(w.auth[0].wasOfficer, true); assert.equal(w.auth[0].isOfficer, false); assert.equal(w.auth[0].authoritative, true);
    assert.equal(lc.accessState(Q), 'active', 'bystander unaffected');
    void O;
  } finally { w.clean(); }
});

test('GH-X02 end to end: a ban committed with no follow-up step done still refuses the old session and sign-in after restart', { timeout: 90000 }, async () => {
  const { startGuild } = require('./hf2-helpers');
  const seed = fixtureDb(); for (const k of ['gearScreens', 'gearFolder', 'series']) seed[k] = []; for (const u of Object.values(seed.users)) u.lastLogin = '2026-01-01T00:00:00.000Z';
  const g = await startGuild({ seed, secret: 'x02'.repeat(22), guild: '111111111111111111' });
  try {
    const officer = await g.login(O, ['9']);
    const person = await g.login(P, ['1']);
    assert.equal((await g.api('GET', '/api/state', { cookie: person })).status, 200);
    await g.stop();
    // "crash right after step 1": only the store commit (ban + lock) exists; no revocation, no hidden data, no save.
    const dir = path.join(g.dir, 'security-ledger');
    const ledger = openLedger({ dir, binding: path.join(g.dir, 'security-ledger-binding.json'), initial: init() });
    const store = openPrivacyStore({ dir, ledger, log: quiet });
    store.banAndLock({ ref: store.ref(P), eraseAfter: Date.now() + 14 * DAY });
    ledger.close();
    await g.start();
    assert.equal((await g.api('GET', '/api/state', { cookie: person })).status, 401, 'old session refused');
    assert.equal(await g.login(P, ['1'], { expectCookie: false }), null, 'sign-in refused');
    const officer2 = await g.login(O, ['9']);
    const q = await g.api('GET', '/api/admin/privacy', { cookie: officer2 });
    const row = q.json.queue.find((x) => x.accountKey === P);
    assert.ok(row && row.trigger === 'ban' && row.state === 'locked' && row.dueAt, 'erase deadline visible');
    void officer;
  } finally { await g.close(); }
});
