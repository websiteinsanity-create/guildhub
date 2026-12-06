'use strict';
// A1 end-to-end: the real server.js with the privacy lifecycle wired on A2's real privacy-store.js (anchored in the
// Security Ledger), real OAuth/ledger/import paths, fake Discord. One extra check copies the tree WITHOUT
// privacy-store.js to prove a missing store means safe mode, not "privacy off".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');
const { P, Q, O, fixtureDb, leftovers } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const SRC = path.join(__dirname, '..');

const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
// db.json is written by a debounced flush (SAVE_DEBOUNCE_MS, 200 ms); wait until it shows what a check needs.
async function waitDb(g, pred) { for (let i = 0; i < 40; i++) { const d = readDb(g); if (pred(d)) return d; await new Promise((r) => setTimeout(r, 50)); } return readDb(g); }
// No upload files and no recurring series in this test; sign-ins older than 30 days so the first role-refresh pass does
// not see the seeded accounts before the test has put them into the fake guild (it would correctly queue departures).
const seed = () => {
  const d = fixtureDb();
  for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = [];
  for (const u of Object.values(d.users)) u.lastLogin = '2026-01-01T00:00:00.000Z';
  return d;
};

// Remediation r8 items 1+2 (K2, P4): erasure, person export and full backup export/import are administrator-only, so the
// acting officer O is also on the env emergency allowlist (DISCORD_ADMIN_USER_IDS). The safe-mode part below restarts
// WITHOUT that allowlist, so it keeps checking what a plain (non-admin) officer gets in Safe Mode, as before.
test('officer erasure request, access export, old backup import, folder restore, rejoin, kick queue, safe mode', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'p'.repeat(64), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: O } });
  try {
    const officer = await g.login(O, ['9']);
    const member = await g.login(Q, ['1']);
    const person = await g.login(P, ['1']);

    // ---- route protection
    assert.equal((await g.api('GET', '/api/admin/privacy')).status, 401, 'no unauthenticated access');
    assert.equal((await g.api('GET', '/api/admin/privacy', { cookie: member })).status, 403);
    assert.equal((await g.api('POST', '/api/admin/privacy/erase', { cookie: member, body: { ownerKey: P } })).status, 403);
    assert.equal((await g.api('GET', `/api/admin/privacy/export?ownerKey=${P}`, { cookie: member })).status, 403);
    const st0 = await g.api('GET', '/api/admin/privacy', { cookie: officer });
    assert.equal(st0.status, 200);
    assert.equal(st0.json.available, true);
    assert.equal(st0.json.policy.automaticErasure, 'retention');   // D11 adaptation (was 'awaiting-policy'): retention.get('memberData')
    assert.equal(st0.json.policy.memberDataDays, 14);
    assert.equal((await g.api('POST', '/api/admin/privacy/erase', { cookie: officer, body: { ownerKey: O } })).status, 400, 'not about yourself');
    assert.equal((await g.api('POST', '/api/admin/privacy/erase', { cookie: officer, body: { ownerKey: 'nope' } })).status, 400);

    // ---- access export (JSON download)
    const ex = await g.api('GET', `/api/admin/privacy/export?ownerKey=${P}`, { cookie: officer });
    assert.equal(ex.status, 200);
    assert.match(ex.headers.get('content-disposition') || '', /attachment; filename="personal-data.json"/);
    const liveName = ex.json.account.name;                           // the Discord nick from the sign-in ('n01')
    assert.equal(ex.json.accountKey, P);
    assert.ok(typeof liveName === 'string' && liveName.length >= 2);
    assert.ok(ex.json.characters.some((m) => m.name === 'Moonvale'));

    // ---- a full backup taken before the erasure (the "old backup")
    const backup = await g.api('GET', '/api/export', { cookie: officer });
    assert.equal(backup.status, 200);
    const oldDbFile = fs.readFileSync(path.join(g.dir, 'db.json'));

    // ---- erasure
    const er = await g.api('POST', '/api/admin/privacy/erase', { cookie: officer, body: { ownerKey: P } });
    assert.equal(er.status, 200, er.text);
    assert.equal(er.json.state, 'done');
    assert.equal((await g.api('GET', '/api/state', { cookie: person })).status, 401, 'the person\'s sessions are gone');
    assert.deepEqual(leftovers(readDb(g)), [], 'db.json on disk has no trace (persist step)');
    assert.ok(!JSON.stringify(readDb(g)).includes(JSON.stringify(liveName)), 'the sign-in name is gone too');
    const loot = readDb(g).loot.find((l) => l.id === 60);
    assert.equal(loot.memberName, 'Former member');
    const audits = (await waitDb(g, (d) => d.auditLog.some((e) => e.action === 'privacy.erasure.request'))).auditLog.filter((e) => /^privacy\./.test(e.action));
    // O18 (owner decision 2026-11-30): the fixture db carries a pre-O18 `player.kick` audit row with a reason, so the startup migration removed
    // it and audited that once, by count only (privacy.kick-reason-scrub). The erasure flow's own entries are unchanged.
    assert.deepEqual(audits.map((e) => e.action).filter((a) => a !== 'privacy.kick-reason-scrub').sort(), ['privacy.access.export', 'privacy.erasure.completed', 'privacy.erasure.request']);
    assert.equal(audits.filter((e) => e.action === 'privacy.kick-reason-scrub').length, 1);
    assert.ok(!JSON.stringify(audits).includes(P) && !JSON.stringify(audits).includes('Zephyrine'), 'privacy audit entries carry no personal detail');

    // ---- /api/import of the old backup: the erased identity does not return
    const imp = await g.api('POST', '/api/import', { cookie: officer, body: backup.json });
    assert.equal(imp.status, 200, imp.text);
    assert.deepEqual(leftovers(readDb(g)), [], 'import of an older backup does not restore the erased person');
    assert.ok(readDb(g).users[Q], 'bystanders restored as normal');
    const st1 = await g.api('GET', '/api/state', { cookie: officer });
    assert.equal(st1.status, 200);
    assert.ok(!JSON.stringify(st1.json).includes('Moonvale'));

    // ---- folder restore: old db.json put back while stopped; startup reconcile scrubs before serving
    await g.stop();
    fs.writeFileSync(path.join(g.dir, 'db.json'), oldDbFile);
    await g.start();
    assert.deepEqual(leftovers(readDb(g)).filter((x) => x !== P), [], 'nothing personal after startup reconcile');
    const st2 = await g.api('GET', '/api/state', { cookie: officer });
    assert.equal(st2.status, 200);
    assert.ok(!JSON.stringify(st2.json).includes('Moonvale') && !JSON.stringify(st2.json).includes('Zephyrine'));

    // ---- legitimate rejoin: P signs in again; the new account carries the new epoch and survives a restart
    const again = await g.login(P, ['1']);
    const me = await g.api('GET', '/api/state', { cookie: again });
    assert.equal(me.status, 200, me.text);
    const rec = (await waitDb(g, (d) => d.users[P] && d.users[P].privacyEpoch)).users[P];
    assert.ok(rec && rec.privacyEpoch, 'new account record stamped with the tombstone epoch');
    assert.equal(rec.accepted, undefined, 'old acceptance does not come back with the new account');
    await g.restart();
    assert.ok(readDb(g).users[P] && readDb(g).users[P].privacyEpoch === rec.privacyEpoch, 'kept across restart');
    // the old backup again: old data scrubbed, the current account kept
    const officer2 = await g.login(O, ['9']);
    const imp2 = await g.api('POST', '/api/import', { cookie: officer2, body: backup.json });
    assert.equal(imp2.status, 200, imp2.text);
    const after2 = readDb(g);
    assert.equal(after2.users[P].privacyEpoch, rec.privacyEpoch);
    assert.ok(!after2.members.some((m) => m.owner === P && m.name === 'Moonvale'));

    // ---- kick (D11 adaptation, was "queued as awaiting-policy, cancellable"): the kick LOCKS at once with a fixed
    // 14-day deadline; nothing is erased yet; every existing session of the kicked account is refused.
    const qSession = await g.login(Q, ['1']);
    const k = await g.api('POST', '/api/admin/kick', { cookie: officer2, body: { basis: 'other', reviewed: true, ownerKey: Q, reason: 'test' } });
    assert.equal(k.status, 200, k.text);
    let q;
    for (let i = 0; i < 20; i++) { q = await g.api('GET', '/api/admin/privacy', { cookie: officer2 }); if (q.json.queue.length) break; await new Promise((r) => setTimeout(r, 50)); }
    assert.deepEqual(q.json.queue.map((x) => [x.trigger, x.state, x.accountKey]), [['kick', 'locked', Q]]);
    assert.equal(Date.parse(q.json.queue[0].dueAt) - Date.parse(q.json.queue[0].queuedAt), 14 * 864e5);
    assert.ok(readDb(g).users[Q], 'not erased before the window ends');
    assert.equal((await g.api('GET', '/api/state', { cookie: qSession })).status, 401, 'existing session refused');
    assert.equal((await g.api('POST', '/api/admin/privacy/cancel', { cookie: officer2, body: { opId: '00000000-0000' } })).status, 404, 'a lock is not a cancellable case');

    // ---- safe mode: store in recovery -> personal data routes 503 with a diagnostic, health and status still answer
    await g.stop();
    fs.rmSync(path.join(g.dir, 'security-ledger', 'privacy-state.json'));   // anchored state gone -> A2 recovery 'state-missing'
    await g.start({ DISCORD_ADMIN_USER_IDS: '' });                         // r8: O is a plain officer again (no admin bypass of the gate)
    assert.equal((await g.api('GET', '/health')).status, 200);
    const sm = await g.api('GET', '/api/state', { cookie: officer2 });
    assert.equal(sm.status, 503);
    assert.equal(sm.json.safeMode, true);
    assert.equal(sm.json.code, 'state-missing');
    // r10 item 7 (owner clarification O8, 2026-11-28: in Safe Mode only administrators have access, no officer view - not
    // even read-only): the plain officer now gets the 503 diagnostic for the privacy status too (was: 200 with
    // safeMode.code). The diagnostic body still carries the Safe Mode code.
    const smStatus = await g.api('GET', '/api/admin/privacy', { cookie: officer2 });
    assert.equal(smStatus.status, 503);
    assert.equal(smStatus.json.safeMode, true);
    assert.equal(smStatus.json.code, 'state-missing');
    assert.equal((await g.api('GET', `/api/admin/privacy/export?ownerKey=${Q}`, { cookie: officer2 })).status, 503);
    assert.equal((await g.api('POST', '/api/import', { cookie: officer2, body: backup.json })).status, 503);
    assert.equal(await g.login(Q, ['1'], { expectCookie: false }), null, 'no sign-in while the store is in recovery');
    assert.ok(g.logs.join('').includes('SAFE MODE (state-missing)'));
  } finally { await g.close(); }
});

// D11/D18 adaptation (was: an invalid value refuses start): the variable is superseded by the memberData retention
// setting; any value is ignored with a warning, nothing about the lock window changes.
test('PRIVACY_DEPARTURE_GRACE_HOURS is superseded: the server starts, warns and ignores it', { timeout: 60000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'q'.repeat(64), guild: GUILD, env: { PRIVACY_DEPARTURE_GRACE_HOURS: 'seven days' } });
  try {
    assert.match(g.logs.join(''), /PRIVACY_DEPARTURE_GRACE_HOURS is superseded/);
    const officer = await g.login(O, ['9']);
    assert.equal((await g.api('GET', '/api/admin/privacy', { cookie: officer })).json.policy.memberDataDays, 14);
  } finally { await g.close(); }
});

test('privacy-store.js missing from the install -> safe mode, not a server without erasure protection', { timeout: 90000 }, async () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-privacy-nostore-'));
  try {
    fs.cpSync(SRC, tree, { recursive: true, filter: (p) => !/[/\\](data|node_modules|\.git)$/.test(p) });
    fs.rmSync(path.join(tree, 'privacy-store.js'));
    const { startGuild: start } = require(path.join(tree, 'test', 'hf2-helpers.js'));
    const g = await start({ seed: seed(), secret: 'r'.repeat(64), guild: GUILD });
    try {
      assert.equal((await g.api('GET', '/health')).status, 200);
      assert.equal(await g.login(O, ['9'], { expectCookie: false }), null, 'no sign-in');
      const st = await g.api('GET', '/api/state', { cookie: g.legacy(O, 'Officer Olga', 'officer') });
      assert.equal(st.status, 503);
      assert.equal(st.json.code, 'privacy-store-unavailable');
      assert.ok(g.logs.join('').includes('SAFE MODE (privacy-store-unavailable)'));
    } finally { await g.close(); }
  } finally { fs.rmSync(tree, { recursive: true, force: true }); }
});
