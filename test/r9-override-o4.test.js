'use strict';
// Remediation r9 items 1 and 2 (Q5, D14, D19, owner clarifications O1 and O4 of 2026-11-27).
//  item 1: every unverified restored account is marked at the db level when a reconciliation begins (all restored keys,
//          not only owners of active characters). While ANY import/restore reconciliation is pending - in-app
//          POST /api/import included - the emergency override is refused (409). Marked accounts stay hidden from officers
//          in every mode. O4: during the override a non-admin session gets access only if its eligibility can be reliably
//          determined; for Discord accounts that needs the privacy store, which is unreadable in Safe Mode - so officers,
//          members and an unmarked restored account all keep the 503 diagnostic; verified administrators keep access.
//  item 2: SupportAI sign-in and SupportAI sessions stay refused in Safe Mode, also during the override.
// Reproduces reviewer probes zz-rev-o1-nochar / zz-rev-o1-support (r8 review findings 1 and 2). Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');
const { createBackupReconciliation } = require('../server-reconcile');
const { harness } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const ADMIN = '791000000000000001', OFF = '791000000000000002', MEM = '791000000000000003', SPARE = '791000000000000004', R = '791000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({
  nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Member'), [SPARE]: user(SPARE, 'Spare') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', active: true, builds: [], rank: 'Member' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false },
});
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const stateFile = (g) => path.join(g.dir, 'security-ledger', 'privacy-state.json');
const OVERRIDE = { reason: 'Raid tonight, the guild needs the app', confirm: true };
async function supportLogin(g, code) {
  const r = await fetch(g.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: g.base }, body: JSON.stringify({ username: 'SupportAI', code }) });
  return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}

test('r9 items 1+2: restore marks block the override; O4 refuses undeterminable non-admin sessions; SupportAI stays out of Safe Mode', { timeout: 180000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'r9'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, SCHEDULER_INTERVAL_MS: '100', MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    // an existing SupportAI session from normal operation
    const gen0 = await g.api('POST', '/api/admin/support-access/generate', { cookie: C.admin, body: {} });
    assert.equal(gen0.status, 200, gen0.text);
    const sup = await supportLogin(g, gen0.json.code);
    assert.equal(sup.status, 200);
    assert.equal((await g.api('GET', '/api/state', { cookie: sup.cookie })).status, 200, 'support session works in normal operation');
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: SPARE } })).status, 200);   // a store commit
    await poll(async () => ({ ok: fs.existsSync(stateFile(g)) }));
    const older = fs.readFileSync(stateFile(g));

    // ---- in-app import: restored account R has NO active character (reviewer finding 1)
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    assert.equal(backup.restoreReconcile, undefined, 'live reconciliation state is never exported');
    backup.users[R] = { id: R, name: 'Restored Rhea', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: false, builds: [], questlogs: [] });
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    await poll(async () => ({ ok: !!(readDb(g).restoreReconcile && readDb(g).restoreReconcile.keys && readDb(g).restoreReconcile.keys[R]) }));
    const marks = readDb(g).restoreReconcile;
    assert.ok(marks.pending && marks.keys[R], 'db-level mark for the unverified restored account (no active character needed)');
    assert.ok(!marks.keys[MEM] && !marks.keys[OFF], 'current accounts are not marked');
    const so0 = await g.api('GET', '/api/state', { cookie: C.off });
    assert.ok(!so0.text.includes('Rheachar') && !so0.text.includes('Restored Rhea'), 'normal mode: hidden from officers');

    // ---- readable recovery (stale generation) while the import reconciliation is pending
    await g.stop();
    fs.writeFileSync(stateFile(g), older); fs.chmodSync(stateFile(g), 0o600);
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    const refused = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: OVERRIDE });
    assert.equal(refused.status, 409, 'override refused while an in-app import reconciliation is pending: ' + refused.text);
    assert.match(refused.json.error, /reconcil/i);
    const m = (await g.api('GET', '/api/admin/maintenance', { cookie: C.admin })).json;
    assert.equal(m.override, null);
    assert.equal(m.overrideBlocked && m.overrideBlocked.code, 'restore-reconciliation-pending');
    const rTok = g.legacy(R, 'Restored Rhea', 'member', { sid: 'old', iat: Date.now() - 1000 });
    assert.equal((await g.api('GET', '/api/state', { cookie: rTok })).status, 503, 'restored account: nothing');
    const sa = await g.api('GET', '/api/state', { cookie: C.admin });
    assert.equal(sa.status, 200, 'the administrator keeps access');
    assert.ok(!sa.text.includes('Rheachar'), 'marked restored data stays hidden even from the admin roster');

    // ---- the same Safe Mode without a pending reconciliation (fixture: reconciliation already completed)
    await g.stop();
    { const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8')); delete d.restoreReconcile; fs.writeFileSync(f, JSON.stringify(d)); }
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    const ov = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: OVERRIDE });
    assert.equal(ov.status, 200, ov.text);
    // O4: no non-admin Discord session can be reliably determined while the store is unreadable
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503, 'O4: officer eligibility not determinable');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503, 'O4: member eligibility not determinable');
    assert.equal((await g.api('GET', '/api/state', { cookie: rTok })).status, 503, 'O4: unmarked restored account without characters refused (reviewer finding 1)');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.admin })).status, 200, 'verified admin keeps access');
    assert.equal(await g.login(OFF, [], { expectCookie: false }), null, 'new non-admin sign-in refused');
    assert.equal((await g.api('GET', '/api/state')).status, 401, 'anonymous: normal authentication');
    // item 2: SupportAI
    assert.equal((await g.api('GET', '/api/state', { cookie: sup.cookie })).status, 503, 'existing SupportAI session refused during the override');
    const gen = await g.api('POST', '/api/admin/support-access/generate', { cookie: C.admin, body: {} });
    assert.equal(gen.status, 200, gen.text);
    const lg = await supportLogin(g, gen.json.code);
    assert.equal(lg.status, 503, 'SupportAI sign-in blocked in Safe Mode even with the override');
    assert.equal(lg.cookie, '', 'no support session issued');
    assert.equal((await g.api('POST', '/api/admin/maintenance/override/end', { cookie: C.admin, body: {} })).status, 200);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503);
  } finally { await g.close(); }
});

test('r9 item 1 (unit): db marks fail closed when the store lost the reconciliation record; finish clears them', async () => {
  const h = harness();
  const P0 = '300000000000000031';
  const engine = createBackupReconciliation({ store: h.store, privacy: h.lc, getDb: () => h.state.db, now: h.now, log: { log() {}, warn() {}, error() {} } });
  const cand = JSON.parse(JSON.stringify(h.state.db));
  cand.users[P0] = { id: P0, name: 'Restored Pia', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
  cand.members.push({ id: 77, owner: P0, name: 'Piachar', active: false, builds: [] });
  engine.begin(cand, { trigger: 'import', liveUsers: h.state.db.users });
  h.state.db = cand;
  engine.afterCommit();
  assert.ok(cand.restoreReconcile.keys[P0], 'marked although the account has no active character');
  assert.ok(cand.restoreReconcile.pending);
  // the store loses its record (e.g. rolled back to an older generation that is later accepted)
  h.store.finishReconciliation();
  assert.equal(h.store.reconciliation(), null);
  engine.syncMarks();
  assert.ok(h.store.reconciliation(), 'reconciliation restarted for the still-marked account');
  assert.equal(h.lc.isRestoreRestricted(P0), true, 'the account stays restricted');
  assert.ok(h.state.db.restoreReconcile.keys[P0]);
});
