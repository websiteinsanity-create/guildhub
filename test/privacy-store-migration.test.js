'use strict';
// privacy-store.js schema v2 (lifecycle v2): migration of a v1 candidate state (crash-safe, idempotent, resumable) and
// the lock / Discord-ban / reconciliation API. Real Security Ledger in a temp dir. Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { openLedger, canonical } = require('../security-ledger');
const { extract } = require('../security-state');
const { openPrivacyStore, migrateV1 } = require('../privacy-store');

const DAY = 864e5;
const A = '770000000000000002', B = '770000000000000003', C = '770000000000000004', D = '770000000000000005', OFF = '770000000000000001';
const init = () => ({ policy: extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } });
const quiet = { error() {}, warn() {}, log() {} };
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-psm-')), dir = path.join(root, 'ledger'), binding = path.join(root, 'binding.json');
  fs.mkdirSync(dir, { mode: 0o700 });
  let l = null, clock = 1_800_000_000_000;
  const f = {
    dir, now: () => clock, tick(ms) { clock += ms; }, ledger: () => l,
    open(opts = {}) { if (l) l.close(); l = openLedger({ dir, binding, initial: init(), allowBootstrap: true }); return openPrivacyStore({ dir, ledger: l, now: f.now, log: quiet, ...opts }); },
    read: () => JSON.parse(fs.readFileSync(path.join(dir, 'privacy-state.json'), 'utf8')),
    // Writes an anchored v1 state exactly as the v1 store did (canonical file + privacy.anchor), as the "existing candidate".
    writeV1(build) {
      const s = f.open();                                // creates the pepper (generation 0, no anchor)
      void s;
      const pepper = JSON.parse(fs.readFileSync(path.join(dir, 'privacy-pepper.json'), 'utf8')).pepper;
      const pepperId = sha('guildhub-privacy-pepper-id\u0000' + pepper);
      const ref = (k) => crypto.createHmac('sha256', Buffer.from(pepper, 'hex')).update(k, 'utf8').digest('hex');
      const v1 = { v: 1, generation: 1, pepperId, ...build(ref) };
      const text = canonical(v1);
      fs.writeFileSync(path.join(dir, 'privacy-state.json'), text, { mode: 0o600 });
      l.append('privacy.anchor', { generation: 1, digest: sha(text) });
      return { ref, text };
    },
    clean() { if (l) l.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
  return f;
}
const v1Candidate = (f, ref) => ({
  tombstones: { [ref(A)]: { ref: ref(A), id: 't1', createdAt: f.now() - 20 * DAY, reason: 'erasure', reviewAfter: f.now() + 25 * DAY, epoch: 'aaaaaaaaaaaaaaaa' } },
  bans: { [ref(B)]: { ref: ref(B), reason: 'Visible ban reason', createdAt: f.now() - 3 * DAY, createdBy: OFF, reviewAfter: f.now() + 362 * DAY } },
  ops: {
    q1: { opId: 'q1', ref: ref(C), trigger: 'departure', createdAt: f.now() - 2 * DAY, steps: [] },        // awaiting-policy case
    q2: { opId: 'q2', ref: ref(D), trigger: 'kick', createdAt: f.now() - 20 * DAY, steps: [] },             // older than the window
    r1: { opId: 'r1', ref: ref(A), trigger: 'request', createdAt: f.now() - DAY, steps: ['revoke', 'tombstone'] },   // started: stays an op
  },
});

test('migration v1 -> v2: bans lose reason/officer key, queued departure/kick ops become locks from their trustworthy creation time, started ops stay', () => {
  const f = fixture();
  try {
    const { ref } = f.writeV1((r) => v1Candidate(f, r));
    const s = f.open({ lockDays: () => 14 });
    assert.deepEqual(s.status(), { ok: true });
    const info = s.info();
    assert.equal(info.schema, 2); assert.equal(info.migratedFrom, 1); assert.equal(info.generation, 2);
    const st = f.read();
    assert.equal(st.v, 2);
    assert.ok(!JSON.stringify(st).includes('Visible ban reason') && !JSON.stringify(st).includes(OFF), 'no reason text, no officer key');
    assert.deepEqual(s.ban(ref(B)), { ref: ref(B), createdAt: f.now() - 3 * DAY, reviewAfter: f.now() + 362 * DAY, source: 'legacy' });
    assert.deepEqual(s.lockOf(ref(C)), { ref: ref(C), reason: 'departure', lockedAt: f.now() - 2 * DAY, eraseAfter: f.now() + 12 * DAY, revokedAt: null });
    assert.deepEqual(s.lockOf(ref(D)), { ref: ref(D), reason: 'kick', lockedAt: f.now() - 20 * DAY, eraseAfter: f.now() - 6 * DAY, revokedAt: null, kick: true }, 'expired window is NOT restarted');
    assert.equal(s.lockOf(ref(B)).reason, 'ban', 'a v1 ban without tombstone/op becomes a ban lock from the ban time');
    assert.equal(s.lockOf(ref(B)).lockedAt, f.now() - 3 * DAY);
    assert.deepEqual(s.pendingOps().map((o) => o.opId), ['r1'], 'started erasure stays an op and resumes');
    assert.equal(s.tombstone(ref(A)).reason, 'erasure');
    assert.equal(s.reconciliation(), null);
    // idempotent: reopening does not migrate or write again
    const s2 = f.open();
    assert.equal(s2.info().generation, 2); assert.equal(s2.info().migratedFrom, null);
  } finally { f.clean(); }
});

for (const phase of ['afterNext', 'afterAnchor', 'afterRename']) {
  test(`migration is crash-safe and resumable: crash at ${phase} -> next open ends with exactly one v2 state`, () => {
    const f = fixture();
    try {
      const { ref } = f.writeV1((r) => v1Candidate(f, r));
      const crashed = f.open({ fault: (p) => { if (p === phase) throw Error('crash'); } });
      const st0 = crashed.status();
      if (phase === 'afterNext') assert.equal(st0.code, 'migration-failed', 'crash before the anchor: v1 is still the committed state');
      const s = f.open();
      assert.deepEqual(s.status(), { ok: true });
      assert.equal(f.read().v, 2);
      assert.equal(s.info().generation, 2, 'one migration generation, not two');
      assert.equal(f.ledger().privacyAnchor().generation, 2);
      assert.ok(s.lockOf(ref(C)) && s.ban(ref(B)));
      assert.ok(!fs.existsSync(path.join(f.dir, 'privacy-state.next.json')));
    } finally { f.clean(); }
  });
}

test('migrateV1 is pure and deterministic (same input, same output); a v1 file never survives a write', () => {
  const f = fixture();
  try {
    const { ref } = f.writeV1((r) => v1Candidate(f, r));
    const v1 = JSON.parse(fs.readFileSync(path.join(f.dir, 'privacy-state.json'), 'utf8'));
    assert.deepEqual(migrateV1(v1, 14), migrateV1(JSON.parse(JSON.stringify(v1)), 14));
    assert.equal(v1.v, 1, 'input untouched');
    const s = f.open();
    s.putTombstone({ ref: ref(C), reason: 'departure' });
    assert.equal(f.read().v, 2);
  } finally { f.clean(); }
});

test('locks: idempotent, deadline fixed at lock time (never moved), stronger reason wins, kick flag sticky; durable across restart', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A);
    const { lock, created } = s.lock({ ref: ra, reason: 'departure', eraseAfter: f.now() + 14 * DAY });
    assert.equal(created, true); assert.equal(lock.revokedAt, null);
    f.tick(DAY);
    const again = s.lock({ ref: ra, reason: 'kick', eraseAfter: f.now() + 30 * DAY });
    assert.equal(again.created, false);
    assert.equal(again.lock.reason, 'kick'); assert.equal(again.lock.kick, true);
    assert.equal(again.lock.eraseAfter, lock.eraseAfter, 'a later lock never extends the deadline');
    assert.equal(s.lock({ ref: ra, reason: 'departure', eraseAfter: f.now() }).lock.reason, 'kick', 'never downgraded');
    assert.throws(() => s.lock({ ref: ra, reason: 'unbanned', eraseAfter: f.now() }), { status: 400 });
    assert.throws(() => s.lock({ ref: s.ref(B), reason: 'departure', eraseAfter: 1 }), { status: 400 }, 'deadline before lock time');
    assert.equal(s.markLockRevoked(ra), true); assert.equal(s.markLockRevoked(ra), false);
    s = f.open();
    assert.equal(s.lockOf(ra).revokedAt, f.now());
    assert.equal(s.unlock(ra), true); assert.equal(s.lockOf(ra), null);
  } finally { f.clean(); }
});

test('banAndLock is ONE commit (ban + lock + revocation intent); liftBan neutralizes tombstone and lock in one commit', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A);
    const g0 = s.info().generation;
    const r = s.banAndLock({ ref: ra, eraseAfter: f.now() + 14 * DAY });
    assert.equal(s.info().generation, g0 + 1, 'exactly one generation');
    assert.equal(r.created, true);
    assert.deepEqual(r.lock, { ref: ra, reason: 'ban', lockedAt: f.now(), eraseAfter: f.now() + 14 * DAY, revokedAt: null });
    assert.equal(s.banAndLock({ ref: ra, eraseAfter: f.now() + 99 * DAY }).created, false, 'idempotent');
    assert.equal(s.info().generation, g0 + 1, 'idempotent writes nothing');
    assert.throws(() => s.unlock(ra), { status: 409 }, 'a banned account is never readmitted');
    s.putTombstone({ ref: ra, reason: 'ban' });
    const g1 = s.info().generation;
    assert.equal(s.liftBan(ra), true);
    assert.equal(s.info().generation, g1 + 1);
    assert.equal(s.ban(ra), null); assert.equal(s.tombstone(ra).reason, 'removed'); assert.equal(s.lockOf(ra).reason, 'unbanned');
    // erased person banned later: classification only, no lock
    const rb = s.ref(B);
    s.putTombstone({ ref: rb, reason: 'departure' });
    const x = s.banAndLock({ ref: rb, eraseAfter: f.now() + DAY, lockData: false });
    assert.equal(x.lock, null); assert.equal(s.tombstone(rb).reason, 'ban');
    s = f.open();
    assert.equal(s.lockOf(ra).reason, 'unbanned');
  } finally { f.clean(); }
});

test('reconciliation record: refs and reason codes only, validated, durable, merged by ref, finished explicitly', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A), rb = s.ref(B);
    s.beginReconciliation({ id: 'recon-0001', trigger: 'import', items: [{ id: 'item-000001', ref: ra, status: 'pending', reasons: ['unverified'] }, { id: 'item-000002', ref: rb, status: 'conflict', reasons: ['banned'] }] });
    assert.throws(() => s.beginReconciliation({ id: 'x', trigger: 'import' }), { status: 400 });
    assert.throws(() => s.beginReconciliation({ id: 'recon-0002', trigger: 'import', items: [{ id: 'item-000003', ref: ra, reasons: ['Some free text'] }] }), /invalid/);
    s.beginReconciliation({ id: 'recon-0002', trigger: 'restore', items: [{ id: 'item-000004', ref: ra, status: 'conflict', reasons: ['not-member'] }] });
    let r = s.reconciliation();
    assert.equal(r.id, 'recon-0001', 'a newer restore extends the pending reconciliation');
    assert.deepEqual(Object.values(r.items).find((x) => x.ref === ra).reasons.sort(), ['not-member', 'unverified'], 'merged, more restrictive');
    s.updateReconciliation({ patches: [{ id: 'item-000001', status: 'verified', resolution: 'verified', resolvedAt: f.now() }], discord: { state: 'complete', at: f.now() } });
    s = f.open();
    r = s.reconciliation();
    assert.equal(r.items['item-000001'].status, 'verified'); assert.equal(r.discord.state, 'complete');
    assert.ok(!JSON.stringify(r).includes(A), 'no account keys');
    assert.equal(s.peek(ra).reconcile.status, 'verified');
    assert.equal(s.finishReconciliation('other'), false);
    assert.equal(s.finishReconciliation('recon-0001'), true);
    assert.equal(s.reconciliation(), null);
  } finally { f.clean(); }
});

test('peek() answers from memory and fails closed (503) in a recovery state', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A);
    s.banAndLock({ ref: ra, eraseAfter: f.now() + DAY });
    const p = s.peek(ra);
    assert.equal(p.ban, true); assert.equal(p.lock.reason, 'ban'); assert.equal(p.opStarted, false);
    f.ledger().close();
    fs.rmSync(path.join(f.dir, 'privacy-state.json'));
    s = f.open();
    assert.equal(s.status().code, 'state-missing');
    assert.throws(() => s.peek(ra), { status: 503 });
  } finally { f.clean(); }
});
