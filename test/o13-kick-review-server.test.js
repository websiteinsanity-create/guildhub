'use strict';
// O13 (owner decision, INSANITY Combined Release 2026-11-30): the SERVER refuses every guild kick that does not carry a
// stated basis and an explicit post-review confirmation - the two fields the C05 review dialog sends
// ({ basis: <one of the review bases>, reviewed: true }). This applies on every path that can exclude someone:
//  - REST: POST /api/admin/kick for officers and administrators, cookie and Bearer transport;
//  - Alliance partner sessions and members: never reach the route;
//  - Discord: no button or command kicks (signed interactions with kick-like payloads change nothing);
//  - automation: the compliance run (warnings, loot eligibility, attendance) never kicks;
//  - inventory: no other production code writes a NEW kick decision (source scan, allow-list documented below).
// A refused request changes nothing (no flag, no deactivation, no session revocation, no erasure, no audit entry) and the
// refusal echoes none of the input. Fictional people and IDs, fake Discord, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');

const ROOT = path.join(__dirname, '..');
const GUILD = '111111111111111111', ALLY = '222222222222222222', ROLE = '900000000000000001';
const id = (n) => '47000000000000' + String(n).padStart(4, '0');
const U = { ADM: id(1), OFF: id(2), MEM: id(3), T1: id(4), T2: id(5), T3: id(6), PARTNER: id(7), T4: id(8) };
const MARK = 'Zq-o13-marker-';                    // marker text: must never be echoed or logged
const keys = crypto.generateKeyPairSync('ed25519');
const PUBKEY_HEX = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
const joinedAt = new Date(Date.now() - 200 * 864e5).toISOString();
const char = (mid, owner, name) => ({ id: mid, owner, name, role: 'DPS', rank: 'Member', active: true, joinedAt, builds: [] });
let G; const C = {};

const kickedState = async (owner) => {
  const ex = (await G.api('GET', '/api/export', { cookie: C.ADM })).json;
  const u = ex.users[owner] || {};
  return { kicked: !!u.kicked, kickDecision: u.kickDecision, active: ex.members.filter((m) => m.owner === owner).map((m) => m.active) };
};
const kickAudits = async () => { const r = await G.api('GET', '/api/admin/audit?action=player.kick&limit=200', { cookie: C.ADM }); assert.equal(r.status, 200, r.text); return r.json.total; };
function interaction(payload) {
  const body = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.sign(null, Buffer.from(ts + body), keys.privateKey).toString('hex');
  return fetch(G.base + '/discord/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': ts }, body })
    .then(async (r) => ({ status: r.status, text: await r.text() }));
}

before(async () => {
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [char(10, U.MEM, 'Mira'), char(11, U.T1, 'Tarn'), char(12, U.T2, 'Tova'), char(13, U.T3, 'Tess'), char(14, U.T4, 'Tull')],
    events: [], points: [], leaves: [], applications: [], warnings: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'o13-secret-not-real', guild: GUILD, alliance: ALLY,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_ADMIN_USER_IDS: U.ADM, DISCORD_OFFICER_USER_IDS: U.ADM, ALLIANCE_OFFICER_USER_IDS: U.PARTNER, DISCORD_PUBLIC_KEY: PUBKEY_HEX } });
  C.ADM = await G.login(U.ADM, []); C.OFF = await G.login(U.OFF, [ROLE]); C.MEM = await G.login(U.MEM, []);
  for (const k of ['T1', 'T2', 'T3', 'T4']) C[k] = await G.login(U[k], []);
  C.PARTNER = await G.login(U.PARTNER, [], { alliance: true });
});
after(async () => { if (G) await G.close(); });

// Every body the route must refuse: no basis, no confirmation, a confirmation that is not literally `true`, an empty,
// blank, oversized, non-string or unknown basis. The legacy pre-O13 call shape ({ownerKey, reason}) is the first case.
const BAD = [
  ['legacy call without basis/confirmation', { reason: MARK + 'legacy' }],
  ['nothing at all', {}],
  ['basis only', { basis: 'conduct' }],
  ['confirmation only', { reviewed: true }],
  ['reviewed false', { basis: 'conduct', reviewed: false }],
  ['reviewed "true" string', { basis: 'conduct', reviewed: 'true' }],
  ['reviewed 1', { basis: 'conduct', reviewed: 1 }],
  ['reviewed null', { basis: 'conduct', reviewed: null }],
  ['basis empty', { basis: '', reviewed: true }],
  ['basis blank', { basis: '   ', reviewed: true }],
  ['basis null', { basis: null, reviewed: true }],
  ['basis number', { basis: 1, reviewed: true }],
  ['basis array', { basis: ['conduct'], reviewed: true }],
  ['basis object', { basis: { v: 'conduct' }, reviewed: true }],
  ['basis unknown', { basis: MARK + 'whim', reviewed: true }],
  ['basis wrong case', { basis: 'Conduct', reviewed: true }],
  ['basis padded', { basis: ' conduct ', reviewed: true }],
  ['basis oversized', { basis: 'conduct' + 'x'.repeat(5000), reviewed: true }],
];

test('O13 REST: officer and administrator kicks without a stated basis and explicit review confirmation are refused and change nothing', async () => {
  const before = await kickedState(U.T1), audits = await kickAudits();
  for (const [who, transport] of [['officer', { cookie: C.OFF }], ['administrator', { cookie: C.ADM }], ['administrator (Bearer)', { bearer: C.ADM.slice('gh_session='.length) }]]) {
    for (const [label, extra] of BAD) {
      const r = await G.api('POST', '/api/admin/kick', { ...transport, body: { ownerKey: U.T1, ...extra } });
      assert.equal(r.status, 400, `${who}: ${label} -> ${r.status} ${r.text}`);
      assert.doesNotMatch(r.text, new RegExp(MARK), `${who}: ${label}: the refusal echoes no input`);
      assert.doesNotMatch(r.text, /x{50}/, `${who}: ${label}: the refusal echoes no input`);
    }
  }
  assert.deepEqual(await kickedState(U.T1), before, 'no kick flag, no decision record, characters still active');
  assert.equal(await kickAudits(), audits, 'no audit entry for a refused kick');
  assert.equal((await G.api('GET', '/api/state', { cookie: C.T1 })).status, 200, 'the target keeps its session (nothing revoked)');
  assert.doesNotMatch(G.logs.join(''), new RegExp(MARK), 'refused input is not logged');
});

test('O13 REST: with a valid basis and reviewed:true the kick succeeds and records only the minimal decision', async () => {
  for (const [who, cookie, target, basis] of [['officer', C.OFF, U.T2, 'attendance'], ['administrator', C.ADM, U.T3, 'other']]) {
    const r = await G.api('POST', '/api/admin/kick', { cookie, body: { ownerKey: target, basis, reviewed: true, reason: 'test' } });
    assert.equal(r.status, 200, `${who}: ${r.text}`);
    const s = await kickedState(target);
    assert.equal(s.kicked, true);
    assert.deepEqual(s.kickDecision, { reviewed: true, basis }, 'enum basis + confirmation only: no free text, no officer key');
    assert.ok(s.active.every((a) => a === false));
    assert.equal((await G.api('GET', '/api/state', { cookie: C[target === U.T2 ? 'T2' : 'T3'] })).status, 401, 'sessions revoked as before');
  }
});

test('O13 other paths: members and Alliance partners never reach the kick, with or without the review fields', async () => {
  const before = await kickedState(U.T4);
  for (const body of [{ ownerKey: U.T4 }, { ownerKey: U.T4, basis: 'conduct', reviewed: true }]) {
    const m = await G.api('POST', '/api/admin/kick', { cookie: C.MEM, body });
    assert.equal(m.status, 403, 'member: ' + m.text);
    const p = await G.api('POST', '/api/admin/kick', { cookie: C.PARTNER, body });
    assert.ok([401, 403, 404].includes(p.status), 'Alliance partner: ' + p.status + ' ' + p.text);
    const p2 = await G.api('GET', `/api/admin/kick-review/${U.T4}`, { cookie: C.PARTNER });
    assert.ok([401, 403, 404].includes(p2.status), 'Alliance partner review: ' + p2.status);
  }
  assert.deepEqual(await kickedState(U.T4), before);
});

test('O13 Discord: no signed button or command interaction kicks anyone', async () => {
  const before = await kickedState(U.T4);
  const user = { id: U.ADM, username: 'adm' };
  for (const payload of [
    { type: 3, id: 'i1', token: 't1', user, data: { custom_id: `kick:${U.T4}` } },
    { type: 3, id: 'i2', token: 't2', user, data: { custom_id: `kick:${U.T4}:conduct:reviewed` } },
    { type: 3, id: 'i3', token: 't3', user, member: { user, roles: [ROLE] }, guild_id: GUILD, data: { custom_id: `admin:kick:${U.T4}` } },
    { type: 2, id: 'i4', token: 't4', member: { user, roles: [ROLE] }, guild_id: GUILD, data: { name: 'kick', options: [{ name: 'user', value: U.T4 }, { name: 'basis', value: 'conduct' }] } },
  ]) {
    const r = await interaction(payload);
    assert.ok(r.status < 500, `interaction ${payload.id}: ${r.status}`);
  }
  assert.deepEqual(await kickedState(U.T4), before, 'Discord interactions never kick');
});

test('O13 automation: the compliance run never kicks, even far over every threshold', async () => {
  for (let i = 0; i < 6; i++) assert.equal((await G.api('POST', '/api/warnings', { cookie: C.OFF, body: { ownerKey: U.T4, reason: 'Synthetic warning ' + i } })).status, 200);
  assert.equal((await G.api('POST', '/api/admin/compliance/run', { cookie: C.OFF, body: {} })).status, 200);
  const s = await kickedState(U.T4);
  assert.equal(s.kicked, false, 'no automatic exclusion');
  assert.ok(s.active.every((a) => a === true));
});

// Inventory guard: the only production code that may create a NEW kick decision is POST /api/admin/kick, and it must
// validate basis and confirmation before it changes anything. Two other writers re-apply an EXISTING state and are
// allow-listed by content: the privacy lifecycle's rejoin (re-applies a recorded kick from a tombstone) and the Security
// Ledger restore reconciliation (fail-closed quarantine of an account that is absent from the authoritative policy).
test('O13 inventory: no other production code path writes a kick, and the route validates before it mutates', () => {
  const files = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
  const hits = [];
  for (const f of files) {
    const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n');
    lines.forEach((l, i) => { if (/\bkicked\s*(?:=|:)\s*true\b/.test(l.replace(/\/\/.*$/, ''))) hits.push(`${f}:${l.trim().slice(0, 60)}`); });
  }
  const allowed = [/^server\.js:db\.users\[owner\]\.kicked = true;/, /^privacy-lifecycle\.js:if \(kicked\) \{ next\.kicked = true;/, /^privacy-lifecycle\.js:if \(rec\.kicked\) return/, /^access\.js:if \(rec\.kicked\) return/, /^security-state\.js:for\(const k of Object\.keys\(db\.users\)\)if\(!Object\.hasOwn\(polic/];
  assert.deepEqual(hits.filter((h) => !allowed.some((re) => re.test(h))), [], 'unexpected kick writer');
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const start = src.indexOf("route('POST', '/api/admin/kick'"), body = src.slice(start, src.indexOf('}, { officer: true });', start));
  const mut = body.indexOf('.kicked = true');
  assert.ok(start > 0 && mut > 0);
  assert.ok(body.indexOf('reviewed') > -1 && body.indexOf('reviewed') < mut && body.indexOf('KICK_BASIS') < mut, 'basis and confirmation are validated before the first mutation');
  assert.doesNotMatch(body.slice(0, mut), /body\.basis === undefined \|\||body\.reviewed === undefined \|\|/, 'no optional-field escape hatch');
});
