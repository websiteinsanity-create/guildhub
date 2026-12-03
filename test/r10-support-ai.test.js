'use strict';
// Remediation r10, item 2 (O9 + INS-026 Option A, O11): SupportAI is an external AI service. Its read access is limited
// to anonymized TECHNICAL views (support-technical.js: allow-list projection + fail-closed detector, blocked on residue);
// the per-person paths (audit entries, gear threads, mercenary pages, voice tracking, attendance statistics, duplicate
// characters, ...) are no longer readable at all. Also item 3: Discord handles from profiles are known names for the
// ticket AI export. Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '792000000000000001', OFF = '792000000000000002', MEM = '792000000000000003', R = '792000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({ nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Memberine') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', active: true, builds: [], rank: 'Member', notes: 'MEMNOTE_X' }],
  profiles: { [MEM]: { discord: 'memhandle', timezone: 'Europe/Berlin', notes: 'PROFILENOTE_MEM' } },
  events: [{ id: 30, title: 'Memchar birthday raid', start: '2027-01-01T20:00:00.000Z', rsvps: { 10: 'yes' }, attended: [], parties: [], pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: false, pinEnabled: false, pinOffsetMinutes: 0, remindersSent: {}, reminderLog: [] }],
  points: [], settings: { applications: { enabled: true }, branding: { name: 'Memberine Guild' }, remindersEnabled: false } });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const NEEDLES = ['Rheachar', 'Restored Rhea', R, MEM, OFF, ADMIN, 'Memchar', 'Memberine', 'memhandle', 'MEMNOTE_X', 'PROFILENOTE_MEM', 'Global 0', 'user00', 'birthday', 'ref_'];
const leaks = (t) => NEEDLES.filter((n) => String(t).includes(n));

test('r10 item 2: SupportAI reads anonymized technical views only; per-person paths are refused; restored data never reaches it', { timeout: 180000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'r10s'.repeat(16), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', username: 'rheauser', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: true, builds: [], questlogs: [] });
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    await poll(async () => ({ ok: !!(readDb(g).restoreReconcile && readDb(g).restoreReconcile.keys && readDb(g).restoreReconcile.keys[R]) }));
    const gen = await g.api('POST', '/api/admin/support-access/generate', { cookie: C.admin, body: {} });
    assert.equal(gen.status, 200);
    const sl = await fetch(g.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: g.base }, body: JSON.stringify({ username: 'SupportAI', code: gen.json.code }) });
    assert.equal(sl.status, 200);
    const sc = (sl.headers.get('set-cookie') || '').split(';')[0];

    // ---- the technical views: readable, no person, no content
    for (const p of ['/api/state', '/api/config', '/api/admin/diagnostics', '/api/admin/audit/actions', '/api/admin/discord-check']) {
      const r = await g.api('GET', p, { cookie: sc });
      assert.equal(r.status, 200, `${p}: ${r.text.slice(0, 300)}`);
      assert.deepEqual(leaks(r.text), [], `SupportAI ${p} leaks`);
    }
    const st = (await g.api('GET', '/api/state', { cookie: sc })).json;
    assert.equal(st.supportView, 'technical');
    assert.equal(st.user.readOnly, true); assert.equal(st.user.support, true);
    assert.deepEqual(st.members, []); assert.deepEqual(st.events, []); assert.deepEqual(st.users, []); assert.deepEqual(st.profiles, {});
    assert.equal(typeof st.counts.members, 'number');
    const cfg = (await g.api('GET', '/api/config', { cookie: sc })).json;
    assert.equal(cfg.guildName, ''); assert.equal(cfg.branding.name, '');
    assert.ok(Array.isArray(cfg.roles) && cfg.roles.length > 0, 'game configuration for the UI stays');

    // ---- every per-person path is refused (no anonymized technical view exists)
    for (const p of ['/api/admin/audit', '/api/gearthreads/10', '/api/gearthreads/10/chat', '/api/gearthreads/942', '/api/merc-event/30', '/api/events/30/tracking-state', '/api/events/30/voice-track/live',
      '/api/attendance-stats', '/api/admin/duplicate-characters', '/api/admin/gear-sections', '/api/admin/skillcores/catalog', '/api/discord/channels', '/api/discord/roles',
      '/api/admin/dm-test', '/api/admin/voice-test', '/api/shotcaller/status', '/api/shotcaller/voice-channels']) {
      const r = await g.api('GET', p, { cookie: sc });
      assert.equal(r.status, 403, `${p}: ${r.status}`);
      assert.deepEqual(leaks(r.text), [], p);
    }

    // ---- item 3: a Discord handle from a profile is a known name for the ticket AI export
    const t = await g.api('POST', '/api/tickets', { cookie: C.off, body: { title: 'Overlay freezes', description: 'ask memhandle about the overlay freeze' } });
    assert.equal(t.status, 200, t.text);
    const pv = await g.api('GET', `/api/tickets/${t.json.id}/export-preview`, { cookie: C.off });
    assert.equal(pv.json.blocked, true, 'profile Discord handle blocks the export');
    assert.ok(pv.json.reasons.some((x) => x.kind === 'name of a known person or character'), JSON.stringify(pv.json.reasons));
    assert.ok(!pv.text.includes('memhandle'));
  } finally { await g.close(); }
});

test('r10 item 2: the support view blocks on residue (409, kinds only) and refuses unknown paths', () => {
  const { createSupportView } = require('../support-technical');
  const v = createSupportView({ names: () => ['Rheachar', 'Restored Rhea'] });
  const blocked = v.view('/api/admin/discord-check', 200, { login: true, botError: 'Rheachar revoked the bot token' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.blocked, true);
  assert.ok(blocked.body.reasons.length > 0 && blocked.body.reasons.every((r) => typeof r.kind === 'string'));
  assert.ok(!JSON.stringify(blocked.body).includes('Rheachar'), 'never the value');
  const ok = v.view('/api/admin/discord-check', 200, { login: true, bot: true, botError: 'Missing Access (50001)', channels: [{ id: '1', name: 'raid-chat' }], roles: [] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.channelCount, 1);
  assert.ok(!JSON.stringify(ok.body).includes('raid-chat'), 'channel names never pass');
  assert.equal(v.view('/api/admin/audit', 200, { entries: [] }).status, 403, 'not a technical view');
  const s = v.view('/api/state', 200, { user: { key: '792000000000000002', name: 'Second', role: 'officer', support: true }, members: [{ id: 1, name: 'Rheachar' }], profiles: { a: {} }, settings: { pointsEnabled: true, officerUserIds: ['792000000000000002'], branding: { name: 'X' }, reminderMinutes: [60] }, partyBuilderNote: 'Rheachar' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body.members, []); assert.equal(s.body.counts.members, 1); assert.equal(s.body.partyBuilderNote, null);
  assert.deepEqual(s.body.settings, { pointsEnabled: true, reminderMinutes: [60] });
  assert.ok(!JSON.stringify(s.body).includes('Second') && !JSON.stringify(s.body).includes('792000000000000002'));
  const e = v.view('/api/state', 404, { error: 'Rheachar not found' });
  assert.deepEqual(e, { status: 404, body: { error: 'Request failed.' } }, 'error texts pass the detector too');
});
