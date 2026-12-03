'use strict';
// privacy-store.js (combined release, A2): API, durability across restart, recovery states, ledger tolerance.
// Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { openLedger } = require('../security-ledger');
const { extract } = require('../security-state');
const { recover } = require('../scripts/ledger-recover');
const { openPrivacyStore, TOMBSTONE_REVIEW_MS, BAN_REVIEW_MS } = require('../privacy-store');

const A = '770000000000000002', B = '770000000000000003', OFF = '770000000000000001';
const init = () => ({ policy: extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } });
const quiet = { error() {}, warn() {}, log() {} };
function fixture({ compactBytes = 1 << 20 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-ps-')), dir = path.join(root, 'ledger'), binding = path.join(root, 'binding.json');
  fs.mkdirSync(dir, { mode: 0o700 });
  let l = null, clock = 1_800_000_000_000;
  const f = {
    root, dir, binding, now: () => clock, tick(ms) { clock += ms; },
    ledger: () => l,
    open(opts = {}) { if (l) l.close(); l = openLedger({ dir, binding, initial: init(), allowBootstrap: true, compactBytes }); return openPrivacyStore({ dir, ledger: l, now: f.now, log: quiet, ...opts }); },
    restart(opts) { return f.open(opts); },
    file: (n) => path.join(dir, n),
    read: (n) => fs.readFileSync(path.join(dir, n), 'utf8'),
    write(n, text) { fs.writeFileSync(path.join(dir, n), text, { mode: 0o600 }); fs.chmodSync(path.join(dir, n), 0o600); },
    journalText() { return fs.readdirSync(dir).filter((n) => /^(events\.jsonl|journal-.*|archive-.*|snapshot-.*)$/.test(n)).map((n) => { const b = fs.readFileSync(path.join(dir, n)); return n.endsWith('.gz') ? zlib.gunzipSync(b).toString() : b.toString(); }).join('\n'); },
    clean() { if (l) l.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
  return f;
}

test('ref is a stable keyed HMAC-SHA256; pepper file 0600 created once and reused', () => {
  const f = fixture();
  try {
    let s = f.open();
    assert.deepEqual(s.status(), { ok: true });
    const r = s.ref(A);
    const pepper = JSON.parse(f.read('privacy-pepper.json')).pepper;
    assert.equal(r, crypto.createHmac('sha256', Buffer.from(pepper, 'hex')).update(A).digest('hex'));
    assert.notEqual(r, crypto.createHash('sha256').update(A).digest('hex'));
    assert.equal(fs.statSync(f.file('privacy-pepper.json')).mode & 0o777, 0o600);
    s = f.restart();
    assert.equal(s.ref(A), r, 'same pepper after restart');
    for (const bad of ['', null, 42, 'valueOf', '__proto__', 'x'.repeat(65), ' x']) assert.throws(() => s.ref(bad), { status: 400 });
  } finally { f.clean(); }
});

test('tombstones: idempotent put, 45-day review flag, rejoin epoch, explicit release only; durable across restart', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A), rb = s.ref(B);
    assert.equal(s.tombstone(ra), null);
    const t = s.putTombstone({ ref: ra, reason: 'kick' });
    assert.equal(t.reviewAfter - t.createdAt, TOMBSTONE_REVIEW_MS);
    assert.equal(TOMBSTONE_REVIEW_MS, 45 * 864e5);
    assert.match(t.epoch, /^[a-f0-9]{16}$/);
    const gen = s.info().generation;
    f.tick(1000);
    assert.deepEqual(s.putTombstone({ ref: ra, reason: 'erasure' }), t, 'idempotent: first record wins');
    assert.equal(s.info().generation, gen, 'idempotent put writes nothing');
    for (const reason of ['x', '', undefined, 'Ban']) assert.throws(() => s.putTombstone({ ref: rb, reason }), { status: 400 });
    assert.throws(() => s.putTombstone({ ref: 'A'.repeat(64), reason: 'kick' }), { status: 400 });
    s.putTombstone({ ref: rb, reason: 'departure' });
    assert.equal(s.listTombstones().length, 2);
    assert.ok(!JSON.stringify(s.listTombstones()).includes(A), 'no account keys');
    const epoch = s.markRejoined(ra);
    assert.notEqual(epoch, t.epoch);
    assert.equal(s.tombstone(ra).epoch, epoch, 'rejoin keeps tombstone, bumps epoch');
    assert.throws(() => s.markRejoined(s.ref(OFF)), { status: 404 });
    assert.deepEqual(s.dueForReview(f.now()), []);
    f.tick(TOMBSTONE_REVIEW_MS);
    assert.deepEqual(s.dueForReview(f.now()).map((x) => x.kind + ':' + x.ref).sort(), ['tombstone:' + ra, 'tombstone:' + rb].sort());
    assert.equal(s.listTombstones().length, 2, 'review is a flag only - never auto-deleted');
    s = f.restart();
    assert.equal(s.listTombstones().length, 2);
    assert.equal(s.tombstone(ra).epoch, epoch);
    assert.equal(s.dueForReview(f.now()).length, 2, 'flag survives restart');
    assert.throws(() => s.releaseTombstone(rb, {}), { status: 400 }, 'actor required');
    assert.equal(s.releaseTombstone(rb, { actor: OFF }), true);
    assert.equal(s.releaseTombstone(rb, { actor: OFF }), false);
    s = f.restart();
    assert.equal(s.tombstone(rb), null);
    assert.ok(s.tombstone(ra));
  } finally { f.clean(); }
});

// Adapted for Decision 13 / K1 (Discord is the only ban interface): a ban keeps the ref only. The v1 reason/actor
// arguments are accepted but never stored, so the former reason/createdBy/400-on-reason assertions became "not stored".
// Unban additionally neutralizes the tombstone classification ban -> removed (formerly the tombstone kept 'ban', F4).
test('bans: 365-day review flag without expiry, idempotent, ref only (no reason text), liftBan deletes the entry and neutralizes the tombstone', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A), rb = s.ref(B);
    const b = s.putBan({ ref: ra, reason: '  Cheating\u0000in raid ', actor: OFF });
    assert.equal(b.reason, undefined, 'no reason text is stored');
    assert.equal(b.createdBy, undefined, 'no officer key is stored');
    assert.equal(b.source, 'discord');
    assert.equal(b.reviewAfter - b.createdAt, BAN_REVIEW_MS);
    assert.equal(BAN_REVIEW_MS, 365 * 864e5);
    assert.deepEqual(s.putBan({ ref: ra, reason: 'other', actor: OFF }), b, 'idempotent');
    assert.throws(() => s.putBan({ ref: 'x' }), { status: 400 });
    assert.throws(() => s.putBan({ ref: rb, source: 'officer' }), { status: 400 });
    s.putTombstone({ ref: ra, reason: 'ban' });
    assert.throws(() => s.markRejoined(ra), { status: 409 }, 'a banned person cannot rejoin');
    assert.throws(() => s.releaseTombstone(ra, { actor: OFF }), { status: 409 }, 'a banned person keeps the tombstone');
    f.tick(BAN_REVIEW_MS * 3);
    assert.ok(s.ban(ra), 'no expiry');
    assert.deepEqual(s.dueForReview(f.now()).filter((x) => x.kind === 'ban').map((x) => x.ref), [ra]);
    const reviewed = s.markBanReviewed(ra, { actor: OFF });
    assert.equal(reviewed.reviewAfter, f.now() + BAN_REVIEW_MS);
    assert.deepEqual(s.dueForReview(f.now()).filter((x) => x.kind === 'ban'), []);
    s = f.restart();
    assert.ok(s.ban(ra));
    assert.equal(s.listBans().length, 1);
    assert.ok(!f.read('privacy-state.json').includes('Cheating'), 'reason never written');
    assert.equal(s.liftBan(ra), true, 'automatic unban (Discord sync) needs no actor');
    assert.equal(s.liftBan(ra, { actor: OFF }), false);
    assert.equal(s.ban(ra), null);
    const text = f.read('privacy-state.json');
    assert.ok(!JSON.stringify(JSON.parse(text).bans).includes(ra), 'ref deleted from the ban map');
    assert.equal(s.tombstone(ra).reason, 'removed', 'tombstone classification ban -> removed (Decision 13)');
    s = f.restart();
    assert.equal(s.ban(ra), null);
    assert.equal(s.tombstone(ra).reason, 'removed');
  } finally { f.clean(); }
});

test('erasure operations: idempotent begin, conflicting reuse refused, steps recorded once, finish removes op only', () => {
  const f = fixture();
  try {
    let s = f.open();
    const ra = s.ref(A);
    const op = s.beginOp({ opId: 'op-1', ref: ra, trigger: 'request' });
    assert.deepEqual(op.steps, []);
    assert.deepEqual(s.beginOp({ opId: 'op-1', ref: ra, trigger: 'request' }), op);
    assert.throws(() => s.beginOp({ opId: 'op-1', ref: ra, trigger: 'ban' }), { status: 409 });
    for (const bad of [{ opId: '../x', ref: ra, trigger: 'request' }, { opId: 'o', ref: ra, trigger: 'timeout' }, { opId: 'o', ref: 'x', trigger: 'kick' }]) assert.throws(() => s.beginOp(bad), { status: 400 });
    s.stepOp('op-1', 'revoke'); s.stepOp('op-1', 'tombstone');
    const gen = s.info().generation;
    s.stepOp('op-1', 'revoke');
    assert.equal(s.info().generation, gen, 'repeated step writes nothing');
    assert.throws(() => s.stepOp('op-1', 'Bad Step'), { status: 400 });
    assert.throws(() => s.stepOp('nope', 'revoke'), { status: 404 });
    s.putTombstone({ ref: ra, reason: 'erasure' });
    assert.throws(() => s.releaseTombstone(ra, { actor: OFF }), { status: 409 }, 'not while an op is pending');
    s = f.restart();
    assert.deepEqual(s.pendingOps().map((o) => [o.opId, o.steps]), [['op-1', ['revoke', 'tombstone']]], 'resume point survives restart');
    assert.equal(s.finishOp('op-1'), true);
    assert.equal(s.finishOp('op-1'), false);
    s = f.restart();
    assert.deepEqual(s.pendingOps(), []);
    assert.ok(s.tombstone(ra), 'tombstone stays after the op finishes');
  } finally { f.clean(); }
});

test('concurrent-ish interleaving: many callers in one tick each get one consistent generation', async () => {
  const f = fixture({ compactBytes: 4096 });
  try {
    let s = f.open();
    const refs = Array.from({ length: 40 }, (_, i) => s.ref('7700000000000001' + String(i).padStart(2, '0')));
    await Promise.all(refs.flatMap((ref, i) => [
      Promise.resolve().then(() => s.putTombstone({ ref, reason: 'departure' })),
      Promise.resolve().then(() => s.putTombstone({ ref, reason: 'kick' })),
      Promise.resolve().then(() => s.beginOp({ opId: 'op' + i, ref, trigger: 'departure' })),
      Promise.resolve().then(() => i % 3 === 0 ? s.putBan({ ref, reason: 'r' + i, actor: OFF }) : null),
      Promise.resolve().then(() => f.ledger().append('audit', { action: 'noise', actor: OFF, target: {} })),
    ]));
    const info = s.info();
    assert.equal(info.tombstones, 40); assert.equal(info.pendingOps, 40); assert.equal(info.bans, 14);
    assert.equal(f.ledger().privacyAnchor().generation, info.generation);
    assert.ok(fs.readdirSync(f.dir).some((n) => n.endsWith('.gz')), 'compaction happened in between');
    s = f.restart();
    assert.deepEqual(s.info(), info);
    assert.equal(s.listTombstones().every((t) => t.reason === 'kick'), true, 'one record per ref; the stronger reason (kick) wins over departure (review F1)');
  } finally { f.clean(); }
});

test('recovery: missing state file with an existing anchor', () => {
  const f = fixture();
  try {
    let s = f.open(); s.putTombstone({ ref: s.ref(A), reason: 'kick' });
    fs.unlinkSync(f.file('privacy-state.json'));
    s = f.restart();
    assert.equal(s.status().ok, false); assert.equal(s.status().code, 'state-missing');
    for (const call of [() => s.tombstone(s.ref(A)), () => s.listBans(), () => s.putBan({ ref: s.ref(A), reason: '', actor: OFF }), () => s.pendingOps(), () => s.dueForReview()]) assert.throws(call, { status: 503 });
    assert.equal(f.ledger().privacyAnchor().generation, 1, 'no new anchor written in recovery');
    assert.ok(!fs.existsSync(f.file('privacy-state.json')), 'nothing recreated');
  } finally { f.clean(); }
});

test('recovery: corrupt state file, tampered state file, unsafe permissions, symlink', () => {
  const f = fixture();
  try {
    let s = f.open(); const ra = s.ref(A); s.putBan({ ref: ra, reason: 'r', actor: OFF });
    const good = f.read('privacy-state.json');
    f.write('privacy-state.json', good.slice(0, -5));
    assert.equal(f.restart().status().code, 'state-corrupt');
    const tampered = JSON.parse(good); tampered.bans = {};
    f.write('privacy-state.json', require('../security-ledger').canonical(tampered));
    assert.equal(f.restart().status().code, 'state-mismatch', 'same generation, different content');
    f.write('privacy-state.json', good); fs.chmodSync(f.file('privacy-state.json'), 0o644);
    assert.equal(f.restart().status().code, 'state-unsafe');
    fs.chmodSync(f.file('privacy-state.json'), 0o600);
    s = f.restart(); assert.deepEqual(s.status(), { ok: true }); assert.ok(s.ban(ra));
    fs.renameSync(f.file('privacy-state.json'), path.join(f.root, 'elsewhere.json'));
    fs.symlinkSync(path.join(f.root, 'elsewhere.json'), f.file('privacy-state.json'));
    assert.equal(f.restart().status().ok, false, 'symlink refused');
  } finally { f.clean(); }
});

test('recovery: rolled-back (older generation) state file and stale backup that still contains a lifted ban', () => {
  const f = fixture();
  try {
    let s = f.open(); const ra = s.ref(A);
    s.putBan({ ref: ra, reason: 'lifted later', actor: OFF });
    const stale = f.read('privacy-state.json');
    s.liftBan(ra, { actor: OFF });
    const current = f.read('privacy-state.json');
    f.write('privacy-state.json', stale);
    s = f.restart();
    assert.equal(s.status().code, 'state-rollback');
    assert.throws(() => s.ban(ra), { status: 503 }, 'the stale ban is never served');
    f.write('privacy-state.json', current);
    s = f.restart();
    assert.deepEqual(s.status(), { ok: true });
    assert.equal(s.ban(ra), null, 'lifted ban stays lifted');
  } finally { f.clean(); }
});

test('recovery: pepper missing, pepper replaced; state without any anchor', () => {
  const f = fixture();
  try {
    let s = f.open(); s.putTombstone({ ref: s.ref(A), reason: 'kick' });
    const pepper = f.read('privacy-pepper.json');
    fs.unlinkSync(f.file('privacy-pepper.json'));
    s = f.restart();
    assert.equal(s.status().code, 'pepper-missing');
    assert.ok(!fs.existsSync(f.file('privacy-pepper.json')), 'pepper is never regenerated once state exists');
    assert.throws(() => s.ref(A), { status: 503 });
    f.write('privacy-pepper.json', require('../security-ledger').canonical({ v: 1, pepper: crypto.randomBytes(32).toString('hex') }));
    assert.equal(f.restart().status().code, 'pepper-mismatch');
    f.write('privacy-pepper.json', pepper);
    assert.deepEqual(f.restart().status(), { ok: true });
  } finally { f.clean(); }
  const g = fixture();
  try {
    g.open();
    g.write('privacy-state.json', '{}');
    assert.equal(g.restart().status().code, 'anchor-missing', 'a state file copied next to an unanchored ledger is refused');
  } finally { g.clean(); }
});

test('crash after .next write, before anchor: generation is discarded, previous state served', () => {
  const f = fixture();
  try {
    let s = f.open(); const ra = s.ref(A), rb = s.ref(B);
    s.putTombstone({ ref: ra, reason: 'kick' });
    s = f.restart({ fault: (p) => { if (p === 'afterNext') throw Error('crash'); } });
    assert.throws(() => s.putBan({ ref: rb, reason: 'x', actor: OFF }), /crash/);
    assert.ok(fs.existsSync(f.file('privacy-state.next.json')), 'staged file left behind as after a real crash');
    s = f.restart();
    assert.deepEqual(s.status(), { ok: true });
    assert.equal(s.ban(rb), null, 'never acknowledged, never committed');
    assert.ok(s.tombstone(ra));
    assert.ok(!fs.existsSync(f.file('privacy-state.next.json')), 'stale staging removed');
    s.putBan({ ref: rb, reason: 'retry', actor: OFF });
    assert.ok(f.restart().ban(rb), 'committed retry');   // D13 adaptation: bans keep no reason text, so the marker is presence
  } finally { f.clean(); }
  const g = fixture();
  try {
    let s = g.open({ fault: (p) => { if (p === 'afterNext') throw Error('crash'); } });
    assert.throws(() => s.putTombstone({ ref: s.ref(A), reason: 'kick' }), /crash/);
    s = g.restart();
    assert.deepEqual(s.status(), { ok: true }, 'first-ever write crashed before its anchor');
    assert.deepEqual(s.listTombstones(), []);
  } finally { g.clean(); }
});

test('crash after anchor, before rename: startup rolls the anchored .next forward', () => {
  const f = fixture();
  try {
    let s = f.open({ fault: (p) => { if (p === 'afterAnchor') throw Error('crash'); } });
    const ra = s.ref(A);
    assert.throws(() => s.putBan({ ref: ra, reason: 'anchored', actor: OFF }), /crash/);
    assert.ok(!fs.existsSync(f.file('privacy-state.json')));
    s = f.restart();
    assert.deepEqual(s.status(), { ok: true });
    assert.ok(s.ban(ra), 'anchored ban rolled forward');   // D13 adaptation: presence instead of reason text
    assert.ok(fs.existsSync(f.file('privacy-state.json')) && !fs.existsSync(f.file('privacy-state.next.json')));
    s = f.restart({ fault: (p) => { if (p === 'afterAnchor') throw Error('crash'); } });
    assert.throws(() => s.liftBan(ra, { actor: OFF }), /crash/);
    s = f.restart();
    assert.equal(s.ban(ra), null, 'second generation rolled forward over an existing state file');
    assert.equal(f.ledger().privacyAnchor().generation, 2);
  } finally { f.clean(); }
});

test('ledger event privacy.anchor: exactly {generation, digest}, consecutive generations, no identifiers in the ledger', () => {
  const f = fixture();
  try {
    let s = f.open(); const ra = s.ref(A);
    const l = f.ledger();
    for (const data of [{}, { generation: 1 }, { generation: 0, digest: 'a'.repeat(64) }, { generation: 1, digest: 'A'.repeat(64) }, { generation: 1.5, digest: 'a'.repeat(64) }, { generation: 1, digest: 'a'.repeat(64), ref: ra }, { generation: 1, digest: 'a'.repeat(64), reason: 'x' }])
      assert.throws(() => l.append('privacy.anchor', data), { status: 400 }, JSON.stringify(data));
    assert.throws(() => l.append('privacy.anchor', { generation: 2, digest: 'a'.repeat(64) }), { status: 400 }, 'skipped generation');
    l.check();
    s.putBan({ ref: ra, reason: 'Visible reason', actor: OFF }); s.putTombstone({ ref: ra, reason: 'ban' }); s.beginOp({ opId: 'o1', ref: ra, trigger: 'ban' });
    assert.throws(() => l.append('privacy.anchor', { generation: 2, digest: 'a'.repeat(64) }), { status: 400 }, 'repeated generation');
    const text = f.journalText();
    assert.equal((text.match(/"privacy\.anchor"/g) || []).length, 3);
    for (const needle of [ra, A, OFF, 'Visible reason', 'o1']) assert.ok(!text.includes(needle), 'ledger must not contain ' + needle);
    assert.equal(l.getState().privacyAnchor.generation, 3);
  } finally { f.clean(); }
});

test('ledger tolerates privacy files: strict startup, cleanup(), compaction (v3 snapshot), offline recovery tool, capacity', () => {
  const f = fixture({ compactBytes: 2048 });
  try {
    let s = f.open();
    fs.writeFileSync(f.file('privacy-state.json.' + crypto.randomUUID() + '.tmp'), 'junk', { mode: 0o600 });
    const ra = s.ref(A);
    s.putBan({ ref: ra, reason: 'kept', actor: OFF });
    for (let i = 0; i < 40; i++) f.ledger().append('audit', { action: 'pad', actor: OFF, target: {}, pad: 'x'.repeat(200) });
    f.ledger().compact();
    const snap = fs.readdirSync(f.dir).find((n) => /^snapshot-/.test(n));
    assert.equal(JSON.parse(f.read(snap)).v, 3, 'anchored snapshot is v3 (RC4 refuses it)');
    s = f.restart();
    assert.deepEqual(s.status(), { ok: true });
    assert.ok(s.ban(ra), 'ban kept across compaction');   // D13 adaptation: presence instead of reason text
    assert.ok(!f.read('privacy-state.json').includes('kept'), 'D13: the reason argument is never stored'); 
    assert.ok(!fs.readdirSync(f.dir).some((n) => n.endsWith('.tmp')), 'stale own staging removed');
    for (const n of ['privacy-state.json', 'privacy-pepper.json']) assert.ok(fs.existsSync(f.file(n)), n + ' survives ledger cleanup()');
    assert.ok(f.ledger().capacity().totalBytes > 0);
    f.ledger().close();
    const v = recover({ dir: f.dir, binding: f.binding, ack: true });
    assert.ok(v.authenticatedEvents > 40, 'offline verification replays privacy.anchor');
  } finally { f.clean(); }
  const g = fixture({ compactBytes: 2048 });
  try {
    g.open();
    for (let i = 0; i < 40; i++) g.ledger().append('audit', { action: 'pad', actor: OFF, target: {}, pad: 'x'.repeat(200) });
    g.ledger().compact();
    const snap = fs.readdirSync(g.dir).find((n) => /^snapshot-/.test(n));
    assert.equal(JSON.parse(g.read(snap)).v, 2, 'a ledger that never anchored keeps the RC4-compatible v2 snapshot');
    assert.equal(g.ledger().privacyAnchor(), null);
  } finally { g.clean(); }
});

test('privacy files never let an empty ledger directory bootstrap over them (missing trust root refused)', () => {
  const f = fixture();
  try {
    let s = f.open(); s.putTombstone({ ref: s.ref(A), reason: 'kick' });
    f.ledger().close();
    for (const n of fs.readdirSync(f.dir)) if (!n.startsWith('privacy-') && n !== 'writer.lock') fs.unlinkSync(f.file(n));
    fs.unlinkSync(f.binding);
    assert.throws(() => openLedger({ dir: f.dir, binding: f.binding, initial: init(), allowBootstrap: true }), /missing trust root/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('status() never throws and reports an unavailable ledger', () => {
  const f = fixture();
  try {
    const s = f.open();
    f.ledger().close();
    assert.deepEqual(s.status(), { ok: false, code: 'ledger-unavailable', message: 'Security Ledger is unavailable.' });
    assert.throws(() => s.listBans(), { status: 503 });
  } finally { f.clean(); }
});
