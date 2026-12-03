'use strict';
// Remediation r10, items 5 and 10 (owner clarification O10, 2026-11-28): a LOCKED re-applicant may receive the decision on
// their own application - only when every recorded lock reason is 'kick' or 'departure'. A review lock (Backup
// Reconciliation "bounded locked review"), a ban, an erasure or a restore restriction gets no decision DM. Receiving the
// decision restores no profile access. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '793000000000000001', OFF = '793000000000000002';
const K = '793000000000000011', D = '793000000000000012', V = '793000000000000013', B = '793000000000000014', R = '793000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: ['1'], lastLogin: new Date().toISOString() });
const seed = () => ({ nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Offi'), [K]: user(K, 'Kay'), [D]: user(D, 'Dee'), [V]: user(V, 'Vee'), [B]: user(B, 'Bee') },
  members: [K, D, V, B].map((k, i) => ({ id: 20 + i, owner: k, name: 'Char' + i, role: 'DPS', active: true, builds: [], rank: 'Member' })),
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false } });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const apply = (g, cookie, n) => g.api('POST', '/api/applications', { cookie, body: { characterName: 'Again' + n, role: 'DPS', about: 'I would like to come back to the guild.' } });

test('r10 items 5/10 (O10): only kick/departure-locked re-applicants get their own decision; review/ban/restore-restricted get none; no profile access', { timeout: 180000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'o10'.repeat(22), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, ROLE_REFRESH_INTERVAL_MS: '250', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN, ['1']), off: await g.login(OFF, ['1']) };
    for (const k of [K, D, V, B]) C[k] = await g.login(k, ['1']);
    for (const k of [K, V, B]) assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: k, reason: 'test' } })).status, 200);
    g.setMember(GUILD, D, null);                                              // D leaves Discord: Decision 12 departure lock
    const dl = await poll(async () => { const q = await g.api('GET', '/api/admin/privacy', { cookie: C.admin }); return { ok: q.json.queue.some((x) => x.accountKey === D && x.kind === 'lock') }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(dl.ok, 'precondition: D departure-locked');
    // every locked person signs in again as an applicant and re-applies
    const A = {};
    for (const [i, k] of [K, D, V, B].entries()) {
      C[k] = await g.login(k, k === D ? [] : ['1'], { inGuild: k !== D });
      assert.ok(C[k], 'sign-in as applicant ' + k);
      const a = await apply(g, C[k], i);
      assert.equal(a.status, 200, a.text);
      A[k] = a.json.id;
    }
    // ---- phase 1: kick- and departure-locked re-applicants receive the decision on their own application (O10)
    g.fake.state.dms.length = 0;
    for (const k of [K, D]) { const r = await g.api('PUT', `/api/applications/${A[k]}`, { cookie: C.off, body: { decision: 'reject', note: 'Not now' } }); assert.equal(r.status, 200, `${k}: ${r.text}`); }
    await poll(async () => ({ ok: g.fake.state.dms.some((x) => x.to === K) && g.fake.state.dms.some((x) => x.to === D) }), { timeoutMs: 8000 });
    assert.ok(g.fake.state.dms.some((x) => x.to === K), 'kick-locked re-applicant receives the decision (O10)');
    assert.ok(g.fake.state.dms.some((x) => x.to === D), 'departure-locked re-applicant receives the decision (O10)');

    // ---- no profile access from the decision (O10)
    const sk = await g.api('GET', '/api/state', { cookie: C[K] });
    assert.equal(sk.status, 200);
    assert.equal(sk.json.user.role, 'applicant');
    for (const f of ['members', 'profiles', 'points', 'loot', 'warnings']) assert.ok(!sk.json[f] || (Array.isArray(sk.json[f]) ? sk.json[f].length === 0 : Object.keys(sk.json[f]).length === 0), `no ${f} for the locked re-applicant`);
    assert.notEqual((await g.api('PUT', `/api/profile/${K}`, { cookie: C[K], body: { timezone: 'UTC' } })).status, 200, 'no profile write');
    assert.notEqual((await g.api('GET', '/api/gearthreads/20', { cookie: C[K] })).status, 200, 'no gear thread of the old character');
    // ---- phase 2: an import brings back R (unverified -> restore-restricted) with a pending application; B is banned on
    // Discord (found by the reconciliation check); V gets a "bounded locked review" on top of the kick lock.
    g.fake.state.bans = { [GUILD]: [B] };
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', username: 'rheauser', role: 'applicant', applicant: true, inGuild: true, discordRoles: [] };
    backup.applications.push({ id: 9950, userKey: R, name: 'Restored Rhea', username: 'rheauser', avatar: '', character: { name: 'Rheachar', role: 'DPS' }, about: 'Restored application text', status: 'pending', at: new Date().toISOString() });
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    const st = await poll(async () => { const r = await g.api('GET', '/api/admin/privacy/reconcile', { cookie: C.admin }); return { ok: r.json && r.json.discord === 'complete', r }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(st.ok, 'Discord check complete');
    g.fake.state.dms.length = 0;
    assert.equal((await g.api('PUT', '/api/applications/9950', { cookie: C.off, body: { decision: 'reject' } })).status, 409, 'an officer cannot decide restricted restored data (item 1)');
    assert.equal((await g.api('PUT', '/api/applications/9950', { cookie: C.admin, body: { decision: 'reject' } })).status, 200, 'the administrator can');
    const items = st.r.json.items;
    const item = items.find((x) => x.name === 'n' + V.slice(-2));   // display name from the fake Discord sign-in (guild nick)
    assert.ok(item, 'V has a reconciliation item: ' + JSON.stringify(items.map((x) => x.name)));
    const rv = await g.api('POST', '/api/admin/privacy/reconcile/resolve', { cookie: C.admin, body: { id: item.id, action: 'review', days: 3 } });
    assert.equal(rv.status, 200, rv.text);
    const rItem = items.find((x) => x.name === 'Restored Rhea');
    assert.equal((await g.api('POST', '/api/admin/privacy/reconcile/resolve', { cookie: C.admin, body: { id: rItem.id, action: 'delete' } })).status, 200);
    const fin = await g.api('POST', '/api/admin/privacy/reconcile/finish', { cookie: C.admin, body: { confirm: true } });
    assert.equal(fin.status, 200, fin.text);
    assert.ok(!readDb(g).restoreReconcile || !Object.keys(readDb(g).restoreReconcile.keys || {}).length, 'no restore mark left: the lock reasons alone decide');
    const bans = await g.api('GET', `/api/admin/bans?ownerKey=${B}`, { cookie: C.admin });
    assert.equal(bans.status, 200, bans.text);
    assert.equal(bans.json.bans.length, 1, 'precondition: B is on the Ban Ledger (Discord ban found by the reconciliation check)');

    // ---- phase 3: decisions for the review-locked and the banned re-applicant: no DM
    for (const k of [V, B]) { const r = await g.api('PUT', `/api/applications/${A[k]}`, { cookie: C.off, body: { decision: 'reject', note: 'Not now' } }); assert.equal(r.status, 200, `${k}: ${r.text}`); }
    await new Promise((r) => setTimeout(r, 600));
    const to = new Set(g.fake.state.dms.map((x) => x.to));
    assert.ok(!to.has(V), 'review-locked (review recorded on top of the kick lock): no decision DM (r10 item 5)');
    assert.ok(!to.has(B), 'banned: no decision DM');
    assert.ok(!to.has(R), 'restore-restricted: no decision DM');
  } finally { await g.close(); }
});
