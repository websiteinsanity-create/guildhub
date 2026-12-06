'use strict';
// R11 item 1 (post-C09 review, MEDIUM C05/LOA): every route that returns a leave record applies the same projection as
// /api/state (extraState): a restricted reason reaches only the person who wrote it, never an officer through a
// PUT (approve/reject, date change) or POST response. Fictional people and IDs, fake Discord, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111', ROLE = '900000000000000001';
const U = { ADM: '450000000000000001', OFF: '450000000000000002', MEM: '450000000000000003', OFF2: '450000000000000006' };
const SECRET = 'Zq-r11-sensitive-marker-42';
let G; const C = {};
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const call = (method, p, cookie, body) => G.api(method, p, { cookie, body });
const ok = async (method, p, cookie, body) => { const r = await call(method, p, cookie, body); assert.equal(r.status, 200, `${method} ${p} -> ${r.status} ${r.text}`); return r; };

before(async () => {
  const joinedAt = new Date(Date.now() - 365 * 864e5).toISOString();
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [
      { id: 10, owner: U.MEM, name: 'Mave', role: 'DPS', rank: 'Member', active: true, joinedAt, builds: [] },
      { id: 11, owner: U.OFF2, name: 'Ofra', role: 'Tank', rank: 'Officer', active: true, joinedAt, builds: [] }],
    events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'r11-c05-secret-not-real', guild: GUILD,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_ADMIN_USER_IDS: U.ADM, DISCORD_OFFICER_USER_IDS: U.ADM } });
  C.ADM = await G.login(U.ADM, []); C.OFF = await G.login(U.OFF, [ROLE]); C.MEM = await G.login(U.MEM, []); C.OFF2 = await G.login(U.OFF2, [ROLE]);
});
after(async () => { if (G) await G.close(); });

async function restrictedLeave(from, to, cookie = C.MEM) {
  const l = (await ok('POST', '/api/leaves', cookie, { from: day(from), to: day(to), reason: SECRET })).json;
  await ok('POST', `/api/leaves/${l.id}/reason/restrict`, cookie, {});
  return l;
}

test('R11 C05: PUT approve/reject by an officer never returns a restricted reason', async () => {
  const l = await restrictedLeave(8, 10);
  for (const status of ['approved', 'rejected']) {
    const r = await ok('PUT', `/api/leaves/${l.id}`, C.OFF, { status });
    assert.equal(r.text.includes(SECRET), false, `PUT status=${status} must not carry the restricted reason`);
    assert.equal(r.json.reason, ''); assert.equal(r.json.reasonRestricted, true); assert.equal(r.json.status, status);
  }
});

test('R11 C05: PUT date change by an officer never returns a restricted reason; stored text is untouched', async () => {
  const l = await restrictedLeave(30, 32);
  const r = await ok('PUT', `/api/leaves/${l.id}`, C.OFF, { from: day(29) });
  assert.equal(r.text.includes(SECRET), false, 'PUT dates-only must not carry the restricted reason');
  assert.equal(r.json.from, day(29)); assert.equal(r.json.reason, '');
  const own = (await ok('GET', '/api/state', C.MEM)).json.leaves.find((x) => x.id === l.id);
  assert.equal(own.reason, SECRET, 'the person still sees what they wrote (projection only, not a removal)');
  assert.equal((await ok('GET', '/api/state', C.OFF)).text.includes(SECRET), false);
});

test('R11 C05: an officer deciding their OWN restricted leave still sees their own reason (owner rule unchanged)', async () => {
  const l = await restrictedLeave(50, 51, C.OFF2);
  const r = await ok('PUT', `/api/leaves/${l.id}`, C.OFF2, { status: 'approved' });
  assert.equal(r.json.reason, SECRET);
});

test('R11 C05: POST /api/leaves response uses the same projection (owner and leadership-for-member paths)', async () => {
  const own = (await ok('POST', '/api/leaves', C.MEM, { from: day(70), to: day(71), reason: 'r11-own' })).json;
  assert.equal(own.reason, 'r11-own', 'the person sees their own new reason');
  const lead = (await ok('POST', '/api/leaves', C.OFF, { ownerKey: U.MEM, from: day(80), to: day(81), reason: 'r11-lead' })).json;
  assert.equal(lead.reason, 'r11-lead', 'a new record is never restricted, so leadership sees what it just entered');
  assert.equal(lead.reasonRestricted, undefined);
});
