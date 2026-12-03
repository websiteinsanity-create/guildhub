'use strict';
// INS-030 follow-up (cross-audit "Over-30-day departures and INS-030"): the Discord RSVP button keeps refreshOne, but
//  (1) ban / lock / erasure / kick are re-checked at the point of action AFTER the awaited membership lookup, and
//  (2) the configured lookup timeout is clamped to <= 2000 ms so the interaction is always answered inside Discord's
//      3-second window, whatever DISCORD_BUTTON_MEMBER_TIMEOUT_MS says.
// Real server.js, fake Discord with a held member lookup (deterministic ordering, no sleeps for synchronization).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const MEMBER_ROLE = '930000000000000001';
const OLD = new Date(Date.now() - 60 * 864e5).toISOString();
const id = (n) => '3000000000000000' + String(n).padStart(2, '0');
const U = { OFF: id(1), STALE: id(2), SLOW: id(3) };
const keys = crypto.generateKeyPairSync('ed25519');
const PUBKEY_HEX = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
const user = (uid, name, extra = {}) => ({ id: uid, name, username: name.toLowerCase(), avatar: '', role: 'member', inGuild: true, accepted: false, discordRoles: [MEMBER_ROLE], lastLogin: OLD, ...extra });
const char = (mid, owner, name) => ({ id: mid, owner, name, role: 'DPS', active: true, joinedAt: OLD, builds: [] });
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
  G = await startGuild({
    seed: { nextId: 9000, users: { [U.OFF]: user(U.OFF, 'Officer', { lastLogin: new Date().toISOString() }), [U.STALE]: user(U.STALE, 'Staleleft', { inGuild: false, discordRoles: [] }), [U.SLOW]: user(U.SLOW, 'Slowpoke', { inGuild: false, discordRoles: [] }) },
      members: [char(601, U.STALE, 'Leftchar'), char(602, U.SLOW, 'Slowchar')], settings: { officerUserIds: [U.OFF], applications: { enabled: true }, branding: {} },
      events: [{ id: 950, title: 'Raid Night', type: 'Raid', start: new Date(Date.now() + 3 * 864e5).toISOString(), rsvps: {}, attended: [], parties: [] }], points: [] },
    secret: 'ins030-race-secret', guild: GUILD,
    env: { DISCORD_MEMBER_ROLE_ID: MEMBER_ROLE, DISCORD_PUBLIC_KEY: PUBKEY_HEX, DISCORD_ADMIN_USER_IDS: U.OFF, DISCORD_BUTTON_MEMBER_TIMEOUT_MS: '10000',
      MEMBERSHIP_RECONCILE_HOURS: '0.0001', MEMBERSHIP_TICK_MS: '1000', MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  G.officer = await G.login(U.OFF, [MEMBER_ROLE]);
  G.setMember(GUILD, U.STALE, [MEMBER_ROLE]);
  G.setMember(GUILD, U.SLOW, [MEMBER_ROLE]);
});
after(async () => { if (G) await G.close(); });

// Runs first: before the membership sweep is switched on (the sweep itself refreshes stale records, D12).
test('the button lookup timeout is clamped to <= 2000 ms (DISCORD_BUTTON_MEMBER_TIMEOUT_MS=10000 configured)', async () => {
  G.fake.state.memberFail = { mode: 'hang' };
  try {
    const t0 = Date.now();
    const r = await interaction({ type: 3, data: { custom_id: 'rsvp:950:no' }, user: { id: U.SLOW } });
    const ms = Date.now() - t0;
    assert.ok(ms < 2900, 'interaction answered after ' + ms + ' ms');
    assert.match(content(r), /not a guild member/i, content(r));
  } finally { G.fake.state.memberFail = null; }
  assert.equal(await rsvpOf(602), undefined);
});

test('a Discord ban that lands while the button\'s membership lookup is awaited is enforced at the point of action', async () => {
  G.fake.state.memberList = true; G.fake.state.banList = true; G.fake.state.bans = { [GUILD]: [] };   // the D12 sweep from here on
  let release; const wait = new Promise((r) => { release = r; });
  G.fake.state.memberHold = { user: U.STALE, wait };
  const pending = interaction({ type: 3, data: { custom_id: 'rsvp:950:yes' }, user: { id: U.STALE } });
  await poll(async () => ({ ok: (G.fake.state.heldLookups || 0) >= 1 }), { timeoutMs: 5000, everyMs: 20 });
  assert.equal(G.fake.state.heldLookups, 1, 'the lookup is in flight');
  G.fake.state.bans[GUILD] = [U.STALE];                     // banned in Discord meanwhile; the sweep records it
  const synced = await poll(async () => { const b = await G.api('GET', '/api/admin/bans', { cookie: G.officer }); return { ok: b.json && b.json.bans && b.json.bans.length === 1 }; }, { timeoutMs: 15000, everyMs: 100 });
  assert.ok(synced.ok, 'ban synchronized while the lookup was held');
  release();                                                 // Discord now answers 200 "member" for the old lookup
  const r = await pending;
  assert.equal(r.status, 200);
  assert.match(content(r), /not a guild member/i, 'refused at the point of action: ' + content(r));
  assert.equal(await rsvpOf(601), undefined);
});

