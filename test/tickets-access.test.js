'use strict';
// Ticket Center authorization against the real Discord sign-in path (fake Discord), support sessions and the
// client-side visibility rules. Every Ticket Center URL - list, detail, files, export, backup - is checked for
// every non-officer identity. Fictional data only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');
const { startServer, png, b64 } = require('./ticket-helpers');

const GUILD = '111111111111111111', ALLIANCE = '222222222222222222', OFFICER_ROLE = '900000000000000001', ALLY_ROLE = '910000000000000001';
const SECRET = 'tickets-access-test-secret-not-real';
const id = (n) => '2000000000000001' + String(n).padStart(2, '0');
const U = { OFF: id(1), OFF_ROLE: id(2), MEM: id(3), APPL: id(4), KICKED: id(5), DEMOTED: id(6) };
const user = (uid, name, extra = {}) => ({ id: uid, name, username: name.toLowerCase(), avatar: '', role: 'member', inGuild: true, accepted: true, ...extra });
let G, T, A;
const C = {};

before(async () => {
  const users = {};
  for (const [k, v] of Object.entries(U)) users[v] = user(v, k[0] + k.slice(1).toLowerCase());
  users[U.APPL] = user(U.APPL, 'Applicant', { role: 'applicant', applicant: true, accepted: false, inGuild: false });
  G = await startGuild({ seed: { nextId: 100, users, members: [], events: [], points: [], settings: { officerUserIds: [U.DEMOTED], applications: { enabled: true }, branding: {} } },
    secret: SECRET, guild: GUILD, alliance: ALLIANCE,
    env: { DISCORD_OFFICER_ROLE_IDS: OFFICER_ROLE, DISCORD_OFFICER_USER_IDS: U.OFF + ',' + U.KICKED, DISCORD_ADMIN_USER_IDS: U.OFF /* r8 item 11 (P1): officer grants are administrator-only */, ALLIANCE_OFFICER_ROLE_IDS: ALLY_ROLE, ROLE_REFRESH_INTERVAL_MS: '300' } });
  C.OFF = await G.login(U.OFF); C.OFF_ROLE = await G.login(U.OFF_ROLE, [OFFICER_ROLE]); C.MEM = await G.login(U.MEM);
  C.KICKED = await G.login(U.KICKED); C.DEMOTED = await G.login(U.DEMOTED);
  C.APPL = await G.login(U.APPL, [], { inGuild: false });
  C.PARTNER = G.mint({ key: '300000000000000001', name: 'Partner', role: 'alliance', allianceGuildId: ALLIANCE, allianceRoles: [ALLY_ROLE], discord: true, exp: Date.now() + 3600e3 });
  C.FORGED = G.mint({ key: U.MEM, name: 'Mem', role: 'officer', discord: true, exp: Date.now() + 3600e3 });   // a token claiming officer for a member
  T = (await G.api('POST', '/api/tickets', { cookie: C.OFF, body: { title: 'Access check', description: 'x', type: 'Bug Report' } })).json;
  assert.equal(T.id, 'TKT-0001', 'precondition: officer can create');
  T = (await G.api('POST', `/api/tickets/${T.id}/attachments`, { cookie: C.OFF, body: { rev: T.rev, name: 'a.png', data: b64(png()) } })).json;
  A = T.attachments[0].id;
});
after(async () => { if (G) await G.close(); });

const urls = () => [['GET', '/api/tickets'], ['GET', `/api/tickets/${T.id}`], ['GET', `/api/tickets/${T.id}/attachments/${A}`], ['GET', `/api/tickets/${T.id}/export-preview`],
  ['GET', `/api/tickets/${T.id}/download?rev=${T.rev}`], ['GET', '/api/tickets/backup'], ['POST', '/api/tickets'], ['PUT', `/api/tickets/${T.id}`], ['POST', `/api/tickets/${T.id}/comments`],
  ['POST', `/api/tickets/${T.id}/attachments`], ['DELETE', `/api/tickets/${T.id}/attachments/${A}?rev=${T.rev}`], ['PUT', '/api/tickets/settings']];

test('officers (user list and Discord role) have access; Discord IDs never needed in an extra ticket role list', async () => {
  for (const c of [C.OFF, C.OFF_ROLE]) assert.equal((await G.api('GET', '/api/tickets', { cookie: c })).status, 200);
  const list = (await G.api('GET', '/api/tickets', { cookie: C.OFF })).json;
  assert.deepEqual(list.assignable.map((p) => p.key).sort(), [U.OFF, U.OFF_ROLE, U.KICKED, U.DEMOTED].sort(), 'assignable = current officers');
  const r = await G.api('PUT', `/api/tickets/${T.id}`, { cookie: C.OFF_ROLE, body: { rev: T.rev, assignee: U.OFF } });
  assert.equal(r.status, 200, 'any officer can assign, no TICKET_ADMIN_USER_IDS needed ' + r.text); T = r.json;
  assert.equal((await G.api('PUT', `/api/tickets/${T.id}`, { cookie: C.OFF, body: { rev: T.rev, assignee: U.MEM } })).status, 400, 'members cannot be assignees');
});

test('members, applicants, alliance partners, forged officer claims and anonymous requests get nothing from any Ticket Center URL', async () => {
  const bad = [];
  for (const [who, cookie] of [['member', C.MEM], ['applicant', C.APPL], ['partner', C.PARTNER], ['forged officer claim', C.FORGED], ['anonymous', undefined]]) {
    for (const [m, u] of urls()) {
      const r = await G.api(m, u, { cookie, body: m === 'GET' || m === 'DELETE' ? undefined : { rev: T.rev, title: 'x', description: 'y', text: 'z', enabled: false, name: 'a.png', data: b64(png()) } });
      if (![401, 403].includes(r.status)) bad.push(`${who} ${m} ${u} -> ${r.status}`);
      if (r.headers.get('content-type')?.startsWith('image/') || r.headers.get('content-type') === 'application/zip') bad.push(`${who} ${m} ${u} received a file`);
    }
  }
  assert.deepEqual(bad, []);
  const after = (await G.api('GET', `/api/tickets/${T.id}`, { cookie: C.OFF })).json;
  assert.equal(after.rev, T.rev, 'no denied request changed the ticket');
});

test('cookie sessions: cross-site and non-JSON mutations are refused', async () => {
  assert.equal((await G.api('POST', '/api/tickets', { cookie: C.OFF, body: { title: 'x', description: 'y' }, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await G.api('POST', '/api/tickets', { cookie: C.OFF, body: 'title=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await G.api('DELETE', `/api/tickets/${T.id}/attachments/${A}?rev=${T.rev}`, { cookie: C.OFF, headers: { Origin: 'https://evil.example' } })).status, 403);
});

test('access ends immediately when an officer is kicked or removed from the officer list', async () => {
  assert.equal((await G.api('GET', '/api/tickets', { cookie: C.KICKED })).status, 200, 'precondition');
  assert.equal((await G.api('POST', '/api/admin/kick', { cookie: C.OFF, body: { basis: 'other', reviewed: true, ownerKey: U.KICKED, reason: 'test' } })).status, 200);
  assert.equal((await G.api('GET', `/api/tickets/${T.id}/attachments/${A}`, { cookie: C.KICKED })).status, 401);
  assert.equal((await G.api('GET', '/api/tickets', { cookie: C.DEMOTED })).status, 200, 'precondition');
  assert.equal((await G.api('PUT', '/api/admin/officers', { cookie: C.OFF, body: { userIds: [] } })).status, 200);
  const r = await G.api('GET', `/api/tickets/${T.id}/download?rev=${T.rev}`, { cookie: C.DEMOTED });
  assert.ok([401, 403].includes(r.status), 'demoted officer: ' + r.status);
});

test('tampering: forged ownership, IDs, history and revision fields are ignored or refused', async () => {
  const t = (await G.api('POST', '/api/tickets', { cookie: C.OFF_ROLE, body: { title: 'Mine', description: 'd', id: 'TKT-0001', createdBy: { key: U.OFF, name: 'Someone else' },
    history: [{ action: 'fake' }], comments: [{ text: 'fake' }], attachments: [{ id: 'aaaaaaaaaaaaaaaa', kind: 'image', ext: 'png' }], guildhubVersion: '9.9.9', rev: 50, assignee: U.OFF } })).json;
  assert.notEqual(t.id, 'TKT-0001'); assert.notEqual(t.createdBy, 'Someone else'); assert.equal(t.history.length, 1); assert.deepEqual(t.comments, []);
  assert.deepEqual(t.attachments, []); assert.notEqual(t.guildhubVersion, '9.9.9'); assert.equal(t.rev, 1); assert.equal(t.assignee, null);
  const p = await G.api('PUT', `/api/tickets/${t.id}`, { cookie: C.OFF_ROLE, body: { rev: t.rev, createdBy: 'x', history: [], created: '2000-01-01', id: 'TKT-0099' } });
  assert.equal(p.status, 200); assert.equal(p.json.id, t.id); assert.equal(p.json.created, t.created); assert.equal(p.json.history.length, 1, 'no-op update records nothing');
  for (const bad of ['__proto__', 'constructor', 'TKT-1', '../db.json', 'TKT-0001%00']) assert.equal((await G.api('GET', '/api/tickets/' + encodeURIComponent(bad), { cookie: C.OFF })).status, 404, bad);
});

test('support sessions cannot reach the Ticket Center at all', async () => {
  const s = await startServer();
  try {
    const off = await s.login('Lead', 'o1');
    const t = (await s.call('/api/tickets', 'POST', { title: 'S', description: 'd' }, off)).body;
    // r8 item 11 (P3 + K2): passcode officers cannot generate support codes (403); the code is issued operator-side
    // with the server stopped (helpers/passcode-db.js), then the same support-session assertions follow.
    assert.equal((await s.call('/api/admin/support-access/generate', 'POST', {}, off)).status, 403);
    await s.stop(); const code = await require('./helpers/passcode-db').operatorSupportCode(s.dir); await s.restart();
    const login = await fetch(s.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: s.base }, body: JSON.stringify({ username: 'SupportAI', code }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (const u of ['/api/tickets', `/api/tickets/${t.id}`, `/api/tickets/${t.id}/export-preview`, `/api/tickets/${t.id}/download?rev=${t.rev}`, '/api/tickets/backup'])
      assert.equal((await fetch(s.base + u, { headers: { Cookie: cookie } })).status, 403, u);
  } finally { await s.close(); }
});

test('client: exactly one Tickets entry for officers, placed in Organization before Leadership/Admin; one Download, no Copy, no format selector', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'tickets.js'), 'utf8');
  assert.equal((app.match(/key: 'tickets'/g) || []).length, 1);
  assert.match(app, /\{ key: 'tickets', label: \(\) => 'Tickets', officer: true \}/);
  assert.match(app, /items: \['events', 'parties', 'points', 'shotcaller', 'tickets'\]/);
  assert.ok(app.indexOf("key: 'organization'") < app.indexOf("key: 'leadership'"));
  assert.doesNotMatch(app, /key: 'feedback'/i);
  assert.match(app, /if \(page === 'tickets'\) return isOfficer\(\) && !S\.user\?\.support && !S\.user\?\.readOnly;/);
  assert.equal((ui.match(/data-tc="download"/g) || []).length, 1);
  assert.doesNotMatch(ui, /clipboard|>\s*Copy\b|data-tc="copy"/i);
  assert.doesNotMatch(ui, /format/i);
});
