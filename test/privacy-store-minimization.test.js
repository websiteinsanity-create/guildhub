'use strict';
// Security Ledger data minimization for FUTURE events (combined release, A2): no kickReason/kickedBy in the
// policy projection, policy patches or import.prepare copies; no names or reasons in ledger `audit` events.
// Enforcement fields (kicked, kickedAt, lastLogin, roles) are kept. History is never rewritten. Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');
const { openLedger } = require('../security-ledger');
const { extract, reconcile, USER } = require('../security-state');
const { ledgerAudit } = require('../server-audit');
const { startGuild } = require('./hf2-helpers');

const init = (policy) => ({ policy: policy || extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } });
const ledgerText = (dir) => fs.readdirSync(dir).filter((n) => /^(events\.jsonl|journal-.*|archive-.*|snapshot-.*)$/.test(n)).map((n) => { const b = fs.readFileSync(path.join(dir, n)); return n.endsWith('.gz') ? zlib.gunzipSync(b).toString() : b.toString(); }).join('\n');
const events = (dir) => ledgerText(dir).split('\n').filter((x) => x.startsWith('{') && x.includes('"seq"')).map((x) => JSON.parse(x)).filter((e) => e.type);

test('projection: kickReason/kickedBy removed; kicked, kickedAt, lastLogin, roles kept', () => {
  assert.deepEqual(USER, ['accepted', 'inGuild', 'discordRoles', 'lastLogin', 'kicked', 'kickedAt', 'role', 'applicant', 'coach']);
  const p = extract({ users: { 7: { name: 'Secretname', kicked: true, kickedAt: 'T', kickedBy: 'Officername', kickReason: 'Reasontext', lastLogin: 'L', role: 'member', discordRoles: ['1'] } }, members: [], settings: {} });
  assert.deepEqual(p.users['7'], { kicked: true, kickedAt: 'T', lastLogin: 'L', role: 'member', discordRoles: ['1'] });
});

test('upgrade over RC4-era history: the next sync deletes old fields by path only; earlier signed events stay byte-identical', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-min-')), dir = path.join(root, 'l'), binding = path.join(root, 'b.json');
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    // RC4-era state: the policy carries kickReason/kickedBy (as the old projection wrote them).
    const old = init(); old.policy.users['7'] = { kicked: true, kickedAt: 'T', kickedBy: 'Officername', kickReason: 'Reasontext', lastLogin: 'L' };
    let l = openLedger({ dir, binding, initial: old, allowBootstrap: true });
    const historyBefore = ledgerText(dir);
    assert.ok(historyBefore.includes('Reasontext'), 'precondition: old history contains the reason');
    l.syncPolicy(extract({ users: { 7: { kicked: true, kickedAt: 'T', kickedBy: 'Officername', kickReason: 'Reasontext', lastLogin: 'L' } }, members: [], settings: {} }));
    const after = ledgerText(dir);
    assert.ok(after.startsWith(historyBefore.trimEnd()), 'history is append-only and untouched');
    const patch = events(dir).at(-1);
    assert.equal(patch.type, 'policy.patch');
    assert.deepEqual(patch.data.del.map((p) => p.join('.')).sort(), ['users.7.kickReason', 'users.7.kickedBy']);
    assert.ok(!JSON.stringify(patch).includes('Reasontext') && !JSON.stringify(patch).includes('Officername'), 'deletion carries no values');
    assert.deepEqual(l.policy().users['7'], { kicked: true, kickedAt: 'T', lastLogin: 'L' });
    l.close(); l = openLedger({ dir, binding, initial: init() });
    assert.equal(l.policy().users['7'].kickReason, undefined, 'replay agrees');
    // reconcile no longer deletes or restores the display-only fields; enforcement fields still come from the ledger.
    const db = { users: { 7: { id: '7', name: 'N', kicked: false, kickReason: 'from db', kickedBy: 'db officer', lastLogin: 'forged-fresh' } }, members: [], settings: {} };
    reconcile(db, l.policy());
    assert.equal(db.users['7'].kicked, true); assert.equal(db.users['7'].lastLogin, 'L', 'lastLogin still cannot be forged by an import');
    assert.equal(db.users['7'].kickReason, 'from db'); assert.equal(db.users['7'].kickedBy, 'db officer');
    l.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ledger audit payload: action, actor key, target type/id only', () => {
  assert.deepEqual(ledgerAudit('player.kick', { key: '1', name: 'Officername' }, { type: 'player', id: '7', name: 'Secretname' }), { action: 'player.kick', actor: '1', target: { type: 'player', id: '7' } });
  assert.deepEqual(ledgerAudit('support.login', null, undefined), { action: 'support.login', actor: '', target: {} });
});

test('end to end: kick, application acceptance and backup import write no names, reasons, kickReason or kickedBy into the ledger', async () => {
  const GUILD = '111111111111111111', id = (n) => '7200000000000001' + String(n).padStart(2, '0');
  const OFF = id(1), KICK = id(2), APPL = id(3);
  const user = (uid, name, extra = {}) => ({ id: uid, name, username: name.toLowerCase(), avatar: '', role: 'member', inGuild: true, accepted: true, ...extra });
  const G = await startGuild({ seed: { nextId: 100, users: { [OFF]: user(OFF, 'Leadzzname'), [KICK]: user(KICK, 'Kickzzname'), [APPL]: user(APPL, 'Applzzname', { role: 'applicant', applicant: true, accepted: false, inGuild: false }) }, members: [{ id: 10, owner: KICK, name: 'Kickzzchar', active: true, builds: [] }], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'minimization-secret-not-real', guild: GUILD, env: { DISCORD_OFFICER_USER_IDS: OFF, DISCORD_ADMIN_USER_IDS: OFF } });   // r8 item 2 (P4): /api/export and /api/import are administrator-only; the acting officer is also on the env emergency allowlist.
  try {
    const dir = path.join(G.dir, 'security-ledger');
    const startSeq = events(dir).length;
    const off = await G.login(OFF), kicked = await G.login(KICK), appl = await G.login(APPL, [], { inGuild: false });
    const exp = (await G.api('GET', '/api/export', { cookie: off })).json;
    assert.equal((await G.api('POST', '/api/admin/kick', { cookie: off, body: { basis: 'other', reviewed: true, ownerKey: KICK, reason: 'Kickzzreason' } })).status, 200);
    assert.equal((await G.api('GET', '/api/state', { cookie: kicked })).status, 401);
    const appRes = await G.api('POST', '/api/applications', { cookie: appl, body: { characterName: 'Applzzchar', role: 'DPS', about: 'I would like to join the guild please.' } }); assert.equal(appRes.status, 200, appRes.text); const app = appRes.json;
    { const r = await G.api('PUT', '/api/applications/' + app.id, { cookie: off, body: { decision: 'accept' } }); assert.equal(r.status, 200, r.text); }
    // The application audit log (DB, erasable) keeps its sentence, but since O18 (owner decision 2026-11-30) WITHOUT the
    // free-text reason (was: /kicked .*\(Kickzzreason\)/ - the reason is no longer stored anywhere).
    const log = (await G.api('GET', '/api/admin/audit?action=player.kick', { cookie: off })).json.entries[0];
    assert.match(log.description, /kicked /);
    assert.doesNotMatch(log.description, /Kickzzreason/);
    const names = [log.byName, log.targetName];
    assert.ok(names.every((n) => typeof n === 'string' && n.length >= 3), 'precondition: display names known');
    { const r = await G.api('POST', '/api/import', { cookie: off, body: exp }); assert.equal(r.status, 200, r.text); }
    const fresh = events(dir).slice(startSeq);
    const types = new Set(fresh.map((e) => e.type));
    for (const t of ['audit', 'policy.patch', 'import.prepare', 'import.commit']) assert.ok(types.has(t), 'exercised ' + t);
    const text = JSON.stringify(fresh);
    for (const needle of [...names.map((n) => JSON.stringify(n)), 'Leadzzname', 'Kickzzname', 'Applzzname', 'Kickzzreason', 'Applzzchar', 'Kickzzchar', 'kickReason', 'kickedBy', '"description"', '"name"'])
      assert.ok(!text.includes(needle), 'new ledger events must not contain ' + needle);
    const audits = fresh.filter((e) => e.type === 'audit' && e.data.action);
    assert.ok(audits.some((e) => e.data.action === 'player.kick' && e.data.target.id === KICK && e.data.actor === OFF), 'accountability kept: who kicked whom, by key');
    assert.ok(audits.some((e) => e.data.action === 'application.accept'));
    // Enforcement unaffected: the imported pre-kick backup does not lift the kick; lastLogin still projected.
    assert.equal(await G.login(KICK).then(async (c) => (await G.api('GET', '/api/admin/audit', { cookie: c })).status), 403, 'kicked person lands as applicant, no officer data');
    const prep = fresh.find((e) => e.type === 'import.prepare');
    assert.equal(prep.data.restrictivePolicy.users[KICK].kicked, true);
    assert.ok(prep.data.policy.users[OFF].lastLogin, 'lastLogin remains projected (role freshness input)');
  } finally { await G.close(); }
});
