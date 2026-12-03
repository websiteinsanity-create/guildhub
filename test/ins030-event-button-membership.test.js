// INS-030: an active GuildHub member is refused by the Discord RSVP buttons with
// "You are not a guild member right now". Hypothesis under test: the button check (access.decide) reads the
// STORED inGuild/discordRoles, and role-refresh only re-checks accounts that signed in within the last 30 days.
// A member whose stored record is stale (old inGuild:false, or missing the member role that was granted after
// their last sign-in) stays an "applicant" for the buttons although Discord says they are a member and their
// character is active on the website. Fictional data only.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const MEMBER_ROLE = '930000000000000001';
const T = '2026-10-01T18:00:00.000Z';
const OLD = new Date(Date.now() - 60 * 864e5).toISOString();     // last sign-in 60 days ago: outside role-refresh's 30-day window
const id = (n) => '3000000000000000' + String(n).padStart(2, '0');
const U = { OFF: id(1), STALE_LEFT: id(2), STALE_ROLE: id(3), GONE: id(4), KICKED: id(5), FLAKY: id(6) };
const keys = crypto.generateKeyPairSync('ed25519');
const PUBKEY_HEX = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
const user = (uid, name, extra = {}) => ({ id: uid, name, username: name.toLowerCase(), avatar: '', role: 'member', inGuild: true, accepted: false, discordRoles: [MEMBER_ROLE], lastLogin: OLD, ...extra });
const char = (mid, owner, name) => ({ id: mid, owner, name, role: 'DPS', active: true, primaryWeapon: 'Staff', secondaryWeapon: 'Crossbow', joinedAt: T, builds: [] });

function seed() {
  return {
    nextId: 9000,
    users: {
      [U.OFF]: user(U.OFF, 'Officer', { lastLogin: new Date().toISOString() }),
      // Stored as "left" from an old observation; really back in the server with the member role.
      [U.STALE_LEFT]: user(U.STALE_LEFT, 'Staleleft', { inGuild: false, discordRoles: [] }),
      // Stored without the member role (granted after the last sign-in); really has it now.
      [U.STALE_ROLE]: user(U.STALE_ROLE, 'Stalerole', { discordRoles: [] }),
      // Really left the Discord server.
      [U.GONE]: user(U.GONE, 'Gone', { inGuild: false, discordRoles: [] }),
      [U.KICKED]: user(U.KICKED, 'Kicked', { kicked: true, kickedAt: T }),
      // Discord answers 5xx for this one.
      [U.FLAKY]: user(U.FLAKY, 'Flaky', { inGuild: false, discordRoles: [] }),
    },
    members: [char(601, U.STALE_LEFT, 'Leftchar'), char(602, U.STALE_ROLE, 'Rolechar'), char(603, U.GONE, 'Gonechar'), char(604, U.KICKED, 'Kickchar'), char(605, U.FLAKY, 'Flakychar')],
    settings: { officerUserIds: [U.OFF], applications: { enabled: true }, branding: {} },
    events: [{ id: 950, title: 'Raid Night', type: 'Raid', start: new Date(Date.now() + 3 * 864e5).toISOString(), rsvps: {}, attended: [], parties: [] }],
    points: [],
  };
}

let G;
function interaction(payload) {
  const body = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.sign(null, Buffer.from(ts + body), keys.privateKey).toString('hex');
  return fetch(G.base + '/discord/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': ts }, body })
    .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
}
const content = (r) => (r.json && r.json.data && r.json.data.content) || '';
const rsvpOf = async (memberId) => (await G.api('GET', '/api/export', { cookie: G.officer })).json.events.find((e) => e.id === 950).rsvps[memberId];

before(async () => {
  G = await startGuild({ seed: seed(), secret: 'ins030-secret-not-real', guild: GUILD,
    env: { DISCORD_MEMBER_ROLE_ID: MEMBER_ROLE, DISCORD_PUBLIC_KEY: PUBKEY_HEX, ROLE_REFRESH_INTERVAL_MS: '600000', DISCORD_ADMIN_USER_IDS: U.OFF } });   // r8 item 2 (P4): /api/export and /api/import are administrator-only; the acting officer is also on the env emergency allowlist.
  G.officer = await G.login(U.OFF, [MEMBER_ROLE]);
  // Real Discord state (bot member lookup): the two stale members are members with the member role.
  G.setMember(GUILD, U.STALE_LEFT, [MEMBER_ROLE]);
  G.setMember(GUILD, U.STALE_ROLE, [MEMBER_ROLE]);
  G.setMember(GUILD, U.GONE, null);
  G.setMember(GUILD, U.KICKED, [MEMBER_ROLE]);
  G.setMember(GUILD, U.FLAKY, [MEMBER_ROLE]);   // Discord would say member, but every lookup fails in the fail-closed tests
});
after(async () => { if (G) await G.close(); });

test('INS-030: stale stored membership (old inGuild:false) — a real member can answer the DM button', async () => {
  const r = await interaction({ type: 3, data: { custom_id: 'rsvp:950:yes' }, user: { id: U.STALE_LEFT } });
  assert.equal(r.status, 200);
  assert.match(content(r), /signed up/i, 'member with a stale stored record was refused: ' + content(r));
  assert.equal(await rsvpOf(601), 'yes');
});

test('INS-030: stale stored roles (member role granted after last sign-in) — schedule button works', async () => {
  const r = await interaction({ type: 3, data: { custom_id: 'schedrsvp:950:yes' }, user: { id: U.STALE_ROLE }, member: { user: { id: U.STALE_ROLE }, roles: [MEMBER_ROLE] }, guild_id: GUILD });
  assert.equal(r.status, 200);
  assert.doesNotMatch(content(r), /not a guild member/i, 'member with stale stored roles was refused: ' + content(r));
  assert.equal(await rsvpOf(602), 'yes');
});

test('INS-030 guard: someone who really left is still refused (B05 unchanged)', async () => {
  for (const cid of ['rsvp:950:yes', 'schedrsvp:950:yes']) {
    const r = await interaction({ type: 3, data: { custom_id: cid }, user: { id: U.GONE } });
    assert.match(content(r), /not a guild member/i, cid + ': ' + content(r));
  }
  assert.equal(await rsvpOf(603), undefined);
});

test('INS-030 guard: a kicked member is refused even though Discord still lists them', async () => {
  const r = await interaction({ type: 3, data: { custom_id: 'rsvp:950:yes' }, user: { id: U.KICKED } });
  assert.match(content(r), /not a guild member/i, content(r));
  assert.equal(await rsvpOf(604), undefined);
});

test('INS-030 guard: a Discord error never grants access (fail closed)', async () => {
  for (const mode of ['500', '403', '429']) {
    G.fake.state.memberFail = { mode, retryAfter: 1 };
    try {
      const r = await interaction({ type: 3, data: { custom_id: 'rsvp:950:yes' }, user: { id: U.FLAKY } });
      assert.match(content(r), /not a guild member/i, mode + ': ' + content(r));
    } finally { G.fake.state.memberFail = null; }
  }
  assert.equal(await rsvpOf(605), undefined);
});

test('INS-030 guard: a hanging Discord lookup still answers the interaction within Discord\'s 3 s window', async () => {
  await new Promise((r) => setTimeout(r, 1200));   // let the 429 back-off from the previous test lapse
  G.fake.state.memberFail = { mode: 'hang' };
  try {
    const t0 = Date.now();
    const r = await interaction({ type: 3, data: { custom_id: 'rsvp:950:no' }, user: { id: U.FLAKY } });
    const ms = Date.now() - t0;
    assert.ok(ms < 2900, 'interaction answered after ' + ms + ' ms');
    assert.match(content(r), /not a guild member/i, content(r));
  } finally { G.fake.state.memberFail = null; }
  assert.equal(await rsvpOf(605), undefined);
});
