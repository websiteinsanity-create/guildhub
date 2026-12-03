// Ban Ledger end to end, lifecycle v2 (Decisions 11/13, K1): real server.js, fake Discord, real OAuth callback.
// ADAPTED (Decision 11/13 intentionally changed behaviour): GuildHub no longer has POST /api/admin/ban or /unban - bans
// are synchronized from Discord (GET /guilds/{g}/bans) by the membership reconciliation and keep the ref only (no
// reason text, no officer key). Kept from the A2 suite: route protection, kick never bans, a ban revokes every session,
// refuses sign-in and application acceptance, survives restart and an old-backup import, unban makes sign-in possible
// again, and a stale privacy-state backup containing a lifted ban fails closed. Fictional data only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const SECRET = 'ban-ledger-test-secret-not-real';
const id = (n) => '7100000000000001' + String(n).padStart(2, '0');
const U = { OFF: id(1), MEM: id(2), KICK: id(3), APPL: id(4), OTHER: id(5), OFF2: id(6) };
const DISCORD_REASON = 'secret-discord-ban-reason';     // what the fake Discord returns as the ban reason
const user = (uid, name, extra = {}) => ({ id: uid, name, username: name.toLowerCase(), avatar: '', role: 'member', inGuild: true, accepted: true, ...extra });
let G;
const C = {};
const ledgerDir = () => path.join(G.dir, 'security-ledger');
const allText = (dir, except = []) => fs.readdirSync(dir).filter((n) => !except.includes(n) && fs.statSync(path.join(dir, n)).isFile()).map((n) => {
  const b = fs.readFileSync(path.join(dir, n));
  return n.endsWith('.gz') ? require('node:zlib').gunzipSync(b).toString('utf8') : b.toString('utf8');
}).join('\n');
const bans = async () => (await G.api('GET', '/api/admin/bans', { cookie: C.OFF })).json;

before(async () => {
  const users = {
    [U.OFF]: user(U.OFF, 'Lead'), [U.OFF2]: user(U.OFF2, 'Second'), [U.MEM]: user(U.MEM, 'Bannedperson'), [U.KICK]: user(U.KICK, 'Kickedperson'), [U.OTHER]: user(U.OTHER, 'Other'),
    [U.APPL]: user(U.APPL, 'Applicantperson', { role: 'applicant', applicant: true, accepted: false, inGuild: false }),
  };
  G = await startGuild({ seed: { nextId: 100, users, members: [{ id: 10, owner: U.MEM, name: 'BanChar', active: true, builds: [] }, { id: 11, owner: U.KICK, name: 'KickChar', active: true, builds: [] }], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: SECRET, guild: GUILD, env: { DISCORD_OFFICER_USER_IDS: `${U.OFF},${U.OFF2}`, DISCORD_ADMIN_USER_IDS: U.OFF, MEMBERSHIP_RECONCILE_HOURS: '0.0001', MEMBERSHIP_TICK_MS: '1000', MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  G.fake.state.memberList = true; G.fake.state.banList = true; G.fake.state.bans = { [GUILD]: [] };
  C.OFF = await G.login(U.OFF); C.OFF2 = await G.login(U.OFF2); C.MEM = await G.login(U.MEM); C.KICK = await G.login(U.KICK); C.OTHER = await G.login(U.OTHER);
  C.APPL = await G.login(U.APPL, [], { inGuild: false });
});
after(async () => { if (G) await G.close(); });

test('no GuildHub ban/unban routes any more; ban list: 401 anonymous, 403 for members, applicants, support and non-admin officers', async () => {
  for (const [m, p, body] of [['POST', '/api/admin/ban', { ownerKey: U.MEM, reason: 'x' }], ['POST', '/api/admin/unban', { ownerKey: U.MEM }]])
    assert.equal((await G.api(m, p, { cookie: C.OFF, body })).status, 404, 'removed: ' + p);
  assert.equal((await G.api('GET', '/api/admin/bans')).status, 401, 'anonymous');
  assert.equal((await G.api('GET', '/api/admin/bans', { cookie: C.OTHER })).status, 403, 'member');
  assert.equal((await G.api('GET', '/api/admin/bans', { cookie: C.APPL })).status, 403, 'applicant');
  assert.equal((await G.api('GET', '/api/admin/bans', { cookie: C.OFF2 })).status, 403, 'an officer is not automatically an admin');
  const code = (await G.api('POST', '/api/admin/support-access/generate', { cookie: C.OFF })).json.code;
  const login = await fetch(G.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: G.base }, body: JSON.stringify({ username: 'SupportAI', code }) });
  assert.equal(login.status, 200);
  const support = login.headers.getSetCookie().find((c) => c.startsWith('gh_session=')).split(';')[0];
  assert.equal((await G.api('GET', '/api/admin/audit/actions', { cookie: support })).status, 200, 'precondition: support session is live');   // r10 item 2: audit entries left the SupportAI policy; the action list is its technical view
  assert.equal((await G.api('GET', '/api/admin/bans', { cookie: support })).status, 403, 'support');
  await G.api('POST', '/api/admin/support-access/revoke', { cookie: C.OFF });
  const list = await bans();
  assert.equal(list.managedIn, 'discord');
  assert.deepEqual(list.bans, []);
  assert.equal((await G.api('GET', '/api/admin/bans?ownerKey=abc', { cookie: C.OFF })).status, 400);
});

test('a kick never creates a ban', async () => {
  const r = await G.api('POST', '/api/admin/kick', { cookie: C.OFF, body: { basis: 'other', reviewed: true, ownerKey: U.KICK, reason: 'kick reason only' } });
  assert.equal(r.status, 200);
  assert.deepEqual((await bans()).bans, []);
});

let exportBeforeBan, staleStateCopy;
test('Discord ban (synchronized): revokes sessions, refuses sign-in and acceptance, keeps no reason; survives restart and old-backup import', async () => {
  exportBeforeBan = (await G.api('GET', '/api/export', { cookie: C.OFF })).json;
  assert.ok(exportBeforeBan && exportBeforeBan.users, 'export taken');
  const app = await G.api('POST', '/api/applications', { cookie: C.APPL, body: { characterName: 'ApplChar', role: 'DPS', about: 'Let me in.' } });
  assert.equal(app.status, 200, app.text);
  assert.equal((await G.api('GET', '/api/state', { cookie: C.MEM })).status, 200, 'precondition: member session works');

  // Banned in Discord (the only ban interface): MEM leaves the member list, both appear in the ban list.
  G.setMember(GUILD, U.MEM, null);
  G.fake.state.bans[GUILD] = [U.MEM, U.APPL];
  const synced = await poll(async () => { const b = await bans(); return { ok: b.bans.length === 2, b }; }, { timeoutMs: 15000, everyMs: 100 });
  assert.equal(synced.b.bans.length, 2, 'ban sync ran');
  const mine = (await G.api('GET', '/api/admin/bans?ownerKey=' + U.MEM, { cookie: C.OFF })).json.bans;
  assert.equal(mine.length, 1); assert.equal(mine[0].source, 'discord'); assert.equal(mine[0].reason, undefined, 'no reason text'); assert.equal(mine[0].createdBy, undefined, 'no officer key');
  assert.equal(mine[0].reviewAfter - mine[0].createdAt, 365 * 864e5); assert.equal(mine[0].reviewDue, false);

  assert.equal((await G.api('GET', '/api/state', { cookie: C.MEM })).status, 401, 'existing session refused');
  assert.equal(await G.login(U.MEM, [], { expectCookie: false, inGuild: false }), null, 'banned account cannot sign in');
  assert.equal((await G.api('PUT', '/api/applications/' + app.json.id, { cookie: C.OFF, body: { decision: 'accept' } })).status, 409, 'banned applicant cannot be accepted (data is locked, not erased)');

  // Discord's ban reason never enters GuildHub: not in db.json, the ledger directory (incl. privacy-state.json) or logs.
  await new Promise((res) => setTimeout(res, 400));     // debounced db flush (SAVE_DEBOUNCE_MS) - only for the file read below
  assert.ok(!fs.readFileSync(path.join(G.dir, 'db.json'), 'utf8').includes(DISCORD_REASON));
  assert.ok(!allText(ledgerDir()).includes(DISCORD_REASON), 'no reason anywhere in the ledger directory');
  assert.ok(!allText(ledgerDir(), ['privacy-state.json', 'privacy-state.next.json']).includes(mine[0].ref), 'no ref in ledger journal');
  assert.ok(!G.logs.join('').includes(DISCORD_REASON), 'no reason in server logs');
  assert.ok(fs.readFileSync(path.join(G.dir, 'db.json'), 'utf8').includes('BanChar'), 'data locked, not erased (14-day window)');
  staleStateCopy = fs.readFileSync(path.join(ledgerDir(), 'privacy-state.json'));

  await G.restart();
  assert.equal(await G.login(U.MEM, [], { expectCookie: false, inGuild: false }), null, 'still banned after restart');
  C.OFF = await G.login(U.OFF);
  const imp = await G.api('POST', '/api/import', { cookie: C.OFF, body: exportBeforeBan });
  assert.equal(imp.status, 200, imp.text);
  assert.equal(await G.login(U.MEM, [], { expectCookie: false, inGuild: false }), null, 'an old backup import cannot lift a ban');
  assert.equal((await bans()).bans.length, 2);
});

test('unban in Discord: entry deleted (ref gone), the person can sign in again after verified readmission', async () => {
  const before = (await G.api('GET', '/api/admin/bans?ownerKey=' + U.MEM, { cookie: C.OFF })).json.bans[0];
  G.fake.state.bans[GUILD] = [U.APPL];
  G.setMember(GUILD, U.MEM, ['1']);
  const synced = await poll(async () => { const b = await bans(); return { ok: b.bans.length === 1, b }; }, { timeoutMs: 15000, everyMs: 100 });
  assert.equal(synced.b.bans.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(ledgerDir(), 'privacy-state.json'), 'utf8'));
  assert.ok(!JSON.stringify(state.bans).includes(before.ref), 'ban ref deleted');
  assert.ok(!JSON.stringify(state.tombstones).includes('"ban"') || !state.tombstones[before.ref] || state.tombstones[before.ref].reason !== 'ban', 'no ban classification left');
  assert.ok(!allText(ledgerDir(), ['privacy-state.json', 'privacy-state.next.json']).includes(before.ref), 'no ref in ledger journal/snapshots');
  const cookie = await G.login(U.MEM, ['1']);
  assert.equal((await G.api('GET', '/api/state', { cookie })).status, 200, 'unbanned person signs in again (verified readmission)');
});

test('stale privacy-state backup that still contains the lifted ban: recovery state, fail closed, no silent re-ban', async () => {
  const file = path.join(ledgerDir(), 'privacy-state.json');
  const good = fs.readFileSync(file);
  await G.stop();
  fs.writeFileSync(file, staleStateCopy); fs.chmodSync(file, 0o600);
  await G.start();
  assert.match(G.logs.join(''), /(privacy-store\] recovery state|\[privacy\] SAFE MODE \()state-rollback/);
  // S1 (D19, K2 Option C): in Safe Mode only administrators may sign in. The non-admin officer still fails closed; the
  // env-allowlisted administrator signs in because Discord itself verifies the ban status live (an in-guild member is not
  // banned; a non-member is checked against GET /guilds/{g}/bans/{u}), independent of the unreadable Ban Ledger.
  assert.equal(await G.login(U.OFF2, [], { expectCookie: false }), null, 'non-admin sign-in fails closed while the Ban Ledger cannot be verified');
  C.OFF = await G.login(U.OFF).catch(() => null);
  assert.ok(C.OFF, 'the allowlisted administrator can sign in during Safe Mode');
  const off = G.mint({ key: U.OFF, name: 'Lead', role: 'officer', discord: true, sid: 'x', iat: Date.now() + 1, exp: Date.now() + 3600e3 });
  const res = await G.api('GET', '/api/admin/bans', { cookie: off });
  assert.equal(res.status, 503, res.text);
  await G.stop();
  fs.writeFileSync(file, good); fs.chmodSync(file, 0o600);
  await G.start();
  C.OFF = await G.login(U.OFF);
  assert.equal((await G.api('GET', '/api/admin/bans?ownerKey=' + U.MEM, { cookie: C.OFF })).json.bans.length, 0, 'lifted ban stays lifted');
  assert.equal((await G.api('GET', '/api/admin/bans?ownerKey=' + U.APPL, { cookie: C.OFF })).json.bans.length, 1, 'other ban intact');
});
