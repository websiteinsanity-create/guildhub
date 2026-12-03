'use strict';
// Decision 12 membership reconciliation + Decision 13 ban sync (membership-reconcile.js) on the privacy lifecycle v2.
// Scripted Discord for the rules; the real discord.js against test/fake-discord.js for pagination and HTTP behaviour.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMembershipReconcile } = require('../membership-reconcile');
const { createRoleRefresh } = require('../role-refresh');
const { createDiscord } = require('../discord');
const { startFakeDiscord } = require('./fake-discord');
const { P, Q, O, T0, DAY, harness } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const MEMBER_ROLE = '1', OFFICER_ROLE = '9';
const OLD = new Date(T0 - 200 * DAY).toISOString();        // dormant: far outside role-refresh's 30-day window

// access.js-like live decision on the stored record (member role '1', officer role '9').
const decideOn = (h) => (key) => {
  const db = h.state.db, rec = db.users[key];
  if (!rec) return null;
  if (rec.kicked) return { role: 'applicant', kicked: true };
  const roles = (rec.discordRoles || []).map(String);
  const officer = (db.settings.officerUserIds || []).includes(key) || roles.includes(OFFICER_ROLE);
  const member = officer || (rec.inGuild === true && (rec.accepted === true || roles.includes(MEMBER_ROLE)));
  return { role: officer ? 'officer' : member ? 'member' : 'applicant', kicked: false };
};
// Scripted Discord: members/bans as maps; page size 2; optional failures by page.
function scripted({ members = {}, bans = [], memberFail = null, banFail = null, perUser = {}, banPerUser = {} } = {}) {
  const d = { botEnabled: true, cfg: { guildId: GUILD }, calls: { members: 0, bans: 0, user: 0, banUser: 0 }, members, bans, memberFail, banFail, perUser, banPerUser };
  const page = (ids, after, limit) => ids.filter((id) => BigInt(id) > BigInt(after)).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, limit);
  d.listGuildMembersPage = async (g, { after, limit }) => {
    const n = d.calls.members++;
    if (d.memberFail && (d.memberFail.page === undefined || n >= d.memberFail.page)) { const f = d.memberFail; if (f.once) d.memberFail = null; return f.result; }
    const ids = page(Object.keys(d.members), after, Math.min(limit, 2));
    return { ok: true, members: ids.map((id) => ({ id, roles: d.members[id] })), last: ids.length < 2 };
  };
  d.listGuildBansPage = async (g, { after, limit }) => {
    d.calls.bans++;
    if (d.banFail) return d.banFail;
    const ids = page(d.bans, after, Math.min(limit, 2));
    return { ok: true, ids, last: ids.length < 2 };
  };
  d.guildMember = async (g, u) => { d.calls.user++; return d.perUser[u] || { ok: false, kind: 'error' }; };
  d.guildBan = async (g, u) => { d.calls.banUser++; return d.banPerUser[u] || { ok: false, kind: 'error' }; };
  return d;
}
function setup(opts = {}, harnessOpts = {}) {
  const h = harness(harnessOpts);
  for (const u of Object.values(h.state.db.users)) u.lastLogin = OLD;
  h.state.db.users[O].discordRoles = [OFFICER_ROLE];
  // The shared fixture gives P every alternative access (coach, guest coach, Alliance officer) and O officer-by-id; the
  // sweep tests start from plain guild members (O officer by Discord role only) and add alternative access explicitly.
  const st = h.state.db.settings;
  st.coachUserIds = []; st.officerUserIds = []; st.allianceAccess.officerUserIds = []; h.state.db.guestCoaches = []; h.state.db.coachLinks = [];
  const discord = scripted(opts);
  const sleeps = [];
  const mr = createMembershipReconcile({ discord, getDb: () => h.state.db, save: () => { h.state.saves++; }, privacy: h.lc, decide: decideOn(h), isOfficerKey: (k) => { const d = decideOn(h)(k); return !!d && d.role === 'officer'; },
    hooks: { authorizationChanged: [(p) => h.state.authChanges.push(p)] }, now: h.now, log: { log() {}, warn() {}, error() {} }, pageDelayMs: 0, perUserDelayMs: 0,
    sleep: async (ms) => { sleeps.push(ms); h.advance(ms); }, maintenance: opts.maintenance || null });
  return { h, discord, mr, sleeps };
}
const everyone = () => ({ [P]: [MEMBER_ROLE], [Q]: [MEMBER_ROLE], [O]: [OFFICER_ROLE] });

test('complete pass over ALL registered accounts (no 30-day cutoff): a dormant member who left is locked; isFresh is not touched', async () => {
  const m = everyone(); delete m[P];
  const { h, mr } = setup({ members: m });
  const rr = createRoleRefresh({ discord: { botEnabled: true, cfg: { guildId: GUILD }, guildMember: async () => ({ ok: false, kind: 'error' }) }, getDb: () => h.state.db, now: h.now, maxStaleMs: 3600e3, log: { log() {}, warn() {} } });
  const freshBefore = [P, Q, O].map((k) => rr.isFresh(k));
  const rep = await mr.runPass();
  assert.equal(rep.complete, true);
  assert.equal(rep.locked, 1);
  assert.equal(h.lc.accessState(P), 'locked');
  assert.equal(h.store.lockOf(h.store.ref(P)).reason, 'departure');
  assert.equal(h.state.db.users[P].inGuild, false);
  assert.equal(h.lc.accessState(Q), 'active');
  assert.deepEqual([P, Q, O].map((k) => rr.isFresh(k)), freshBefore, 'role-refresh freshness unchanged by the sweep');
  assert.equal(h.state.db.users[Q].lastLogin, OLD, 'lastLogin untouched');
  assert.equal(mr.due(), false, 'a complete pass resets the 24 h schedule');
  h.advance(12 * 3600e3);
  assert.equal(mr.due(), true, 'due again within 24 h');
});

for (const [label, result] of [['an error page', { ok: false, kind: 'error' }], ['a timeout', { ok: false, kind: 'error', status: undefined }], ['a malformed page', { ok: false, kind: 'error' }]]) {
  test(`partial pass (${label} on page 2) concludes nothing`, async () => {
    const m = everyone(); delete m[P];
    const { h, mr } = setup({ members: m, memberFail: { page: 1, result } });
    const rep = await mr.runPass();
    assert.equal(rep.complete, false);
    assert.equal(rep.locked, 0);
    assert.equal(h.lc.accessState(P), 'active');
    assert.equal(h.state.db.users[P].inGuild, true);
    assert.deepEqual(h.store.listLocks(), []);
    assert.equal(mr.due(), true, 'an incomplete pass does not count');
  });
}

test('429: a short Retry-After is honoured and the pass completes; a long one aborts, concludes nothing and backs off', async () => {
  const m = everyone(); delete m[P];
  const a = setup({ members: m, memberFail: { page: 1, once: true, result: { ok: false, kind: 'rate_limited', retryAfter: 2 } } });
  const rep = await a.mr.runPass();
  assert.deepEqual(a.sleeps, [2000]);
  assert.equal(rep.complete, true); assert.equal(rep.locked, 1);
  const b = setup({ members: m, memberFail: { page: 1, result: { ok: false, kind: 'rate_limited', retryAfter: 120 } } });
  const rep2 = await b.mr.runPass();
  assert.equal(rep2.complete, false); assert.equal(rep2.locked, 0);
  assert.ok(b.mr.stats().blockedUntil > b.h.now());
  const calls = b.discord.calls.members;
  assert.equal(await b.mr.tick(), null, 'no pass while backing off');
  assert.equal(b.discord.calls.members, calls);
});

test('member list not permitted (403): bounded per-user fallback; only an explicit 10007 concludes "not a member"', async () => {
  const { h, mr, discord } = setup({ memberFail: { result: { ok: false, kind: 'no_access', status: 403 } }, perUser: { [P]: { ok: false, kind: 'not_member' }, [Q]: { ok: false, kind: 'error' }, [O]: { ok: true, roles: [OFFICER_ROLE] } } });
  const rep = await mr.runPass();
  assert.equal(discord.calls.user, 3);
  assert.equal(rep.locked, 1);
  assert.equal(h.lc.accessState(P), 'locked');
  assert.equal(h.lc.accessState(Q), 'active', 'an error for Q concludes nothing');
  assert.equal(h.state.db.users[Q].inGuild, true);
});

test('alternative access is respected: officers/coaches by id, guest coaches and Alliance officers are never locked for missing membership', async () => {
  const { h, mr } = setup({ members: {} });
  const db = h.state.db;
  db.settings.officerUserIds = [O];
  db.guestCoaches = [{ id: 1, discordId: P, name: 'x' }];
  db.settings.allianceAccess.officerUserIds = [Q];
  const rep = await mr.runPass();
  assert.equal(rep.complete, true);
  assert.deepEqual(h.store.listLocks(), [], JSON.stringify(rep));
});

test('applicants who never were members are not locked; a member who lost the member role (no acceptance, no alt access) is', async () => {
  const { h, mr } = setup({ members: { [P]: [], [Q]: [], [O]: [OFFICER_ROLE] } });
  const db = h.state.db;
  db.users['300000000000000077'] = { id: '300000000000000077', name: 'Appl', role: 'applicant', inGuild: false, lastLogin: OLD };
  db.users[P].accepted = false;                     // P was a member only through the member role
  db.users[Q].accepted = true;                      // Q's accepted application keeps eligibility (access.js semantics)
  const rep = await mr.runPass();
  assert.equal(h.lc.accessState('300000000000000077'), 'active');
  assert.equal(h.lc.accessState(P), 'locked', 'role-missing -> loss-of-eligibility lifecycle');
  assert.equal(h.lc.accessState(Q), 'active');
  assert.equal(rep.locked, 1);
});

test('authorizationChanged: officer loss and regain observed authoritatively are emitted; errors emit nothing', async () => {
  const { h, mr, discord } = setup({ members: everyone() });
  h.state.db.users[O].accepted = true;
  discord.members[O] = [MEMBER_ROLE];                // officer role removed in Discord
  await mr.runPass();
  assert.deepEqual(h.state.authChanges.map((x) => [x.key, x.wasOfficer, x.isOfficer, x.authoritative]), [[O, true, false, true]]);
  discord.memberFail = { result: { ok: false, kind: 'error' } };
  h.advance(13 * 3600e3); await mr.runPass();
  assert.equal(h.state.authChanges.length, 1, 'nothing on errors');
  discord.memberFail = null; discord.members[O] = [OFFICER_ROLE];
  h.advance(13 * 3600e3); await mr.runPass();
  assert.deepEqual(h.state.authChanges.map((x) => [x.key, x.isOfficer]), [[O, false], [O, true]]);
});

test('verified readmission inside the window: a locked departure listed again with the member role is unlocked and restored', async () => {
  const m = everyone(); delete m[P];
  const { h, mr, discord } = setup({ members: m });
  await mr.runPass();
  assert.equal(h.lc.accessState(P), 'locked');
  discord.members[P] = [MEMBER_ROLE];
  h.advance(3 * DAY);
  const rep = await mr.runPass();
  assert.equal(rep.readmitted, 1);
  assert.equal(h.lc.accessState(P), 'active');
  assert.ok(h.state.db.members.find((x) => x.id === 10).active);
});

test('bans: a complete Discord ban list locks (reason never read), an absent entry is an unban; an incomplete list lifts nothing', async () => {
  const m = everyone(); delete m[P];                 // a Discord ban also removes the member
  const { h, mr, discord } = setup({ members: m, bans: [P, '399999999999999999'] });
  const rep = await mr.runPass();
  assert.equal(rep.banned, 1, 'only the registered account is stored (never-registered ids are not)');
  assert.equal(h.lc.accessState(P), 'banned');
  assert.equal(h.store.listBans().length, 1);
  assert.equal(h.store.listBans()[0].reason, undefined);
  discord.bans = [];
  discord.banFail = { ok: false, kind: 'error' };
  h.advance(13 * 3600e3); await mr.runPass();
  assert.equal(h.store.listBans().length, 1, 'incomplete list: no unban');
  discord.banFail = null;
  h.advance(13 * 3600e3);
  const rep3 = await mr.runPass();
  assert.equal(rep3.unbanned, 1);
  assert.equal(h.store.listBans().length, 0);
  assert.equal(h.store.lockOf(h.store.ref(P)).reason, 'unbanned', 'data stays locked until verified readmission');
  assert.equal(h.lc.accessState(P), 'locked');
  discord.members[P] = [MEMBER_ROLE];               // rejoined the Discord server with the member role
  h.advance(13 * 3600e3);
  const rep4 = await mr.runPass();
  assert.equal(rep4.readmitted, 1);
  assert.equal(h.lc.accessState(P), 'active');
});

test('ban list not permitted: per-user GET /bans/{u} fallback (200 bans, 404/10026 lifts)', async () => {
  const { h, mr, discord } = setup({ members: everyone(), banFail: { ok: false, kind: 'no_access', status: 403 }, banPerUser: { [P]: { ok: true, banned: true }, [Q]: { ok: true, banned: false }, [O]: { ok: false, kind: 'error' } } });
  await mr.runPass();
  assert.equal(h.lc.accessState(P), 'banned');
  discord.banPerUser[P] = { ok: true, banned: false };
  h.advance(13 * 3600e3); await mr.runPass();
  assert.equal(h.store.listBans().length, 0);
});

test('maintenance: personal-data-job paused -> the sweep changes nothing', async () => {
  const m = everyone(); delete m[P];
  const { h, mr } = setup({ members: m, bans: [Q], maintenance: { allows: (k) => k !== 'personal-data-job' } });
  const rep = await mr.runPass();
  assert.equal(rep.skipped, 'paused');
  assert.deepEqual(h.store.listLocks(), []); assert.deepEqual(h.store.listBans(), []);
});

test('real discord.js against the fake Discord: pagination (limit) over several pages, Discord ban reason never returned, 429/500 inconclusive', async () => {
  const fake = await startFakeDiscord();
  try {
    fake.state.memberList = true; fake.state.banList = true;
    fake.state.guildMembersByGuild = { [GUILD]: { [Q]: { roles: [MEMBER_ROLE] }, [O]: { roles: [OFFICER_ROLE] }, '300000000000000010': { roles: [] }, '300000000000000011': { roles: [] }, '300000000000000012': { roles: [] } } };
    fake.state.bans = { [GUILD]: [P] };
    const discord = createDiscord({ DISCORD_BOT_TOKEN: 'bot', DISCORD_GUILD_ID: GUILD, DISCORD_API_BASE: fake.url, DISCORD_MEMBER_TIMEOUT_MS: '300' });
    const h = harness();
    const mk = () => createMembershipReconcile({ discord, getDb: () => h.state.db, privacy: h.lc, decide: decideOn(h), now: h.now, log: { log() {}, warn() {}, error() {} }, pageLimit: 2, pageDelayMs: 0, maxRetryWaitMs: 0 });
    let mr = mk();
    const ev = await mr.collect();
    assert.equal(ev.members.complete, true);
    assert.equal(ev.members.roles.size, 5);
    assert.equal(fake.state.listCalls.members, 3, '5 members at limit 2 -> 3 pages');
    assert.deepEqual([...ev.bans.ids], [P]);
    assert.ok(!JSON.stringify([...ev.bans.ids]).includes('secret'), 'reason text is not part of the evidence');
    const page = await discord.listGuildBansPage(GUILD, {});
    assert.deepEqual(Object.keys(page).sort(), ['ids', 'last', 'ok']);
    for (const mode of ['429', '500', 'hang']) {
      fake.state.memberListFail = { mode, page: fake.state.listCalls.members + 1, retryAfter: 1 };
      mr = mk();
      const e2 = await mr.collect();
      assert.equal(e2.members, null, mode + ': incomplete -> no conclusion');
      fake.state.memberListFail = null;
    }
    assert.deepEqual(await discord.guildBan(GUILD, P), { ok: true, banned: true });
    assert.deepEqual(await discord.guildBan(GUILD, Q), { ok: true, banned: false });
  } finally { fake.close(); }
});
