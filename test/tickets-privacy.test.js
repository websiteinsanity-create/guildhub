'use strict';
// Ticket Center: anonymization of former officers (tickets-privacy.js + server-tickets.js), end to end against the
// real Discord sign-in path (fake Discord), kicks, departures, role checks, leave of absence, ticket and database
// restores. Fictional people and IDs only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');
const { readZip, png, b64 } = require('./ticket-helpers');
const P = require('../tickets-privacy');

// ------------------------------------------------------------------ unit: rules and time bounds
test('unit: identity states - only kicked, departed or missing accounts count as a permanent loss', () => {
  assert.equal(P.identityState(null), 'unmanaged');
  assert.equal(P.identityState({ exists: false }), 'gone');
  assert.equal(P.identityState({ exists: true, officer: true, kicked: false, inGuild: false }), 'officer', 'officer by user id keeps access');
  assert.equal(P.identityState({ exists: true, officer: false, kicked: true, inGuild: true }), 'kicked');
  assert.equal(P.identityState({ exists: true, officer: false, kicked: false, inGuild: false }), 'departed');
  assert.equal(P.identityState({ exists: true, officer: false, kicked: false, inGuild: true }), 'member', 'demoted or stale role check: still a member');
  // S3 (Decision 16): a privacy-lifecycle lock or ban is an officer loss as well; 'erased' applies at once.
  assert.deepEqual([...P.LOST].sort(), ['banned', 'departed', 'gone', 'kicked', 'locked']);
  assert.equal(P.identityState({ exists: true, officer: true, kicked: false, inGuild: true }, 'locked'), 'locked', 'a locked officer has lost access');
  assert.equal(P.identityState({ exists: true, officer: false, kicked: false, inGuild: true }, 'unknown'), 'member', 'store unavailable: never a loss');
});

test('unit: names, usernames, IDs and mentions are replaced as whole words; shared, short and vocabulary names are left alone', () => {
  const ID = '300000000000000042';
  const r = P.rules(ID, ['Rivaldo', 'riva_x', 'Al', 'Bug', 'Nova'], ['Nova']);
  const c = { n: 0 };
  const out = P.scrub(`Rivaldo saw it; ask rivaldo or <@${ID}> / <@!${ID}> (id ${ID}). riva_x logged in. Rivaldos and xRivaldo stay. Al and Bug and Nova stay. ${ID}9 stays.`, r, c);
  assert.equal(out, `${P.ANON} saw it; ask ${P.ANON} or ${P.ANON} / ${P.ANON} (id ${P.ANON}). ${P.ANON} logged in. Rivaldos and xRivaldo stay. Al and Bug and Nova stay. ${ID}9 stays.`);
  assert.equal(c.n, 6);
  assert.equal(P.hashKey(ID).length, 64);
  assert.ok(!P.hashKey(ID).includes(ID));
});

test('unit: a person who came back keeps contributions made after the anonymization when older data is restored', () => {
  const K = '300000000000000043', at = (h) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();
  const t = { id: 'TKT-0001', created: at(1), updated: at(5), title: 'x', description: 'Kira found it', createdBy: { key: K, name: 'Kira' }, assignee: { key: K, name: 'Kira' },
    comments: [{ id: 'a', at: at(2), author: { key: K, name: 'Kira' }, text: 'old note by Kira' }, { id: 'b', at: at(4), author: { key: K, name: 'Kira' }, text: 'new note by Kira' }],
    history: [{ at: at(1), author: { key: K, name: 'Kira' }, action: 'Created ticket' }, { at: at(2), author: { key: 'L', name: 'Lead' }, action: 'Assigned to Kira' }, { at: at(4), author: { key: K, name: 'Kira' }, action: 'Added note' }],
    attachments: [] };
  const res = P.anonymizeTicket(t, K, P.rules(K, ['Kira'], ['Lead']), Date.parse(at(3)));
  assert.ok(res.changed);
  assert.equal(t.createdBy.name, P.ANON); assert.equal(t.assignee.name, P.ANON); assert.equal(t.comments[0].author.name, P.ANON);
  assert.equal(t.comments[0].text, 'old note by ' + P.ANON);
  assert.deepEqual(t.comments[1].author, { key: K, name: 'Kira' }, 'later contribution untouched');
  assert.equal(t.comments[1].text, 'new note by Kira');
  assert.equal(t.history[1].action, 'Assigned to ' + P.ANON);
  assert.deepEqual(t.history[1].author, { key: 'L', name: 'Lead' }, 'other officers untouched');
  assert.deepEqual(t.history[2].author, { key: K, name: 'Kira' });
  assert.equal(P.anonymizeTicket(t, K, P.rules(K, ['Kira'], ['Lead']), Date.parse(at(3))).changed, false, 'idempotent');
});

// ------------------------------------------------------------------ end to end
const GUILD = '111111111111111111', OFFICER_ROLE = '900000000000000001';
const SECRET = 'tickets-privacy-test-secret-not-real';
const id = (n) => '3000000000000001' + String(n).padStart(2, '0');
const U = { LEAD: id(1), RIVA: id(2), DEP: id(3), AWAY: id(4), BACK: id(5), DEMO: id(6), MEM: id(7) };
const NICK = { LEAD: 'Leadra', RIVA: 'Rivaldo', DEP: 'Departa', AWAY: 'Awayne', BACK: 'Backus', DEMO: 'Demotra', MEM: 'Memberly' };
const FORMER = ['RIVA', 'DEP'];
let G;
const C = {}, T = {};
let oldTicketBackup, oldCoreExport;

async function loginAs(k, roles) {
  G.setMember(GUILD, U[k], roles);
  G.fake.state.guildMembers[U[k]].nick = NICK[k];
  G.fake.state.guildMembersByGuild[GUILD][U[k]].nick = NICK[k];
  const s0 = await fetch(G.base + '/auth/discord', { redirect: 'manual' });
  const jar = s0.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
  const st = new URL(s0.headers.get('location')).searchParams.get('state');
  const cb = await fetch(`${G.base}/auth/discord/callback?code=${U[k]}&state=${st}`, { redirect: 'manual', headers: { Cookie: jar } });
  const c = cb.headers.getSetCookie().find((x) => x.startsWith('gh_session=') && !x.startsWith('gh_session=;'));
  assert.ok(c, 'sign-in ' + k);
  return c.split(';')[0];
}
const api = async (method, p, cookie, body) => { const r = await G.api(method, p, { cookie, body }); return r; };
const ok = async (method, p, cookie, body) => { const r = await api(method, p, cookie, body); assert.ok(r.status === 200, `${method} ${p} -> ${r.status} ${r.text}`); return r.json; };
const raw = async (p, cookie) => { const r = await fetch(G.base + p, { headers: { Cookie: cookie } }); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) }; };
const usernameOf = (k) => 'user' + U[k].slice(-3);
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 100)); } }
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(G.dir, f), 'utf8'));
// S3 (Decision 16/18): the attribution window is retention 'officerAttribution' days (1-30, default 14) instead of
// TICKET_ANONYMIZE_GRACE_HOURS. To let the window pass without waiting, the stored deadline of the given people is moved
// into the past while the server is stopped (the same durable record the server reads at start-up).
function expireWindows(keys) {
  const f = path.join(G.dir, 'ticket-privacy.json'), reg = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const k of keys) { const e = reg.pending[P.hashKey(U[k])]; assert.ok(e && e.until, 'attribution window recorded for ' + k); e.until = new Date(Date.now() - 1000).toISOString(); }
  fs.writeFileSync(f, JSON.stringify(reg), { mode: 0o600 });
}
const coreView = (db) => ({
  members: db.members, events: db.events, points: db.points, loot: db.loot, leaves: db.leaves, applications: db.applications, settings: db.settings,
  users: Object.fromEntries(Object.entries(db.users).map(([k, u]) => [k, { name: u.name, username: u.username, avatar: u.avatar, kicked: !!u.kicked, inGuild: u.inGuild, accepted: u.accepted }])),
});

before(async () => {
  const users = {};
  const character = { name: 'Backchar', role: 'Tank', primaryWeapon: '', secondaryWeapon: '', gearScore: 0, level: 1, specialization: '', questlogs: [], discord: '', timezone: '', notes: '', active: true };
  G = await startGuild({
    seed: { nextId: 100, users, members: [], events: [], points: [], leaves: [],
      applications: [{ id: 60, userKey: U.BACK, name: 'Backus', username: '', avatar: '', character, about: 'Coming back after a break.', status: 'pending', at: new Date().toISOString() }],
      settings: { officerUserIds: [U.DEMO], applications: { enabled: true }, branding: {} } },
    secret: SECRET, guild: GUILD,
    // S3: Leadra is also on the administrator allowlist (K2): the operator backup and the privacy review are admin-only.
    env: { DISCORD_OFFICER_ROLE_IDS: OFFICER_ROLE, DISCORD_OFFICER_USER_IDS: U.LEAD, DISCORD_ADMIN_USER_IDS: U.LEAD, ROLE_REFRESH_INTERVAL_MS: '300' } });
  C.LEAD = await loginAs('LEAD', []);
  for (const k of ['RIVA', 'DEP', 'AWAY', 'BACK']) C[k] = await loginAs(k, [OFFICER_ROLE]);
  C.DEMO = await loginAs('DEMO', []);
  C.MEM = await loginAs('MEM', []);
  // Ticket 1: reported by the lead, mentions the two officers who will leave; everyone works on it.
  let t = await ok('POST', '/api/tickets', C.LEAD, { title: 'Attendance stuck after reconnect', type: 'Bug Report',
    description: `Rivaldo saw it first, <@${U.RIVA}> has the log. Departa confirmed on TEST.`, steps: '1. Start session\n2. Reconnect', diagnostics: `requested by ${usernameOf('RIVA')} (${U.RIVA})` });
  for (const k of ['RIVA', 'DEP', 'AWAY', 'BACK', 'DEMO', 'LEAD']) t = await ok('POST', `/api/tickets/${t.id}/comments`, C[k], { text: `Note from ${NICK[k]}: checked.` });
  t = await ok('PUT', `/api/tickets/${t.id}`, C.LEAD, { rev: t.rev, assignee: U.RIVA });
  T.one = t.id;
  // Ticket 2: reported by Rivaldo with a screenshot and a log that names him; assigned to Departa.
  t = await ok('POST', '/api/tickets', C.RIVA, { title: 'Overlay flickers', type: 'Improvement', description: 'Flicker on the party overlay.' });
  t = await ok('POST', `/api/tickets/${t.id}/attachments`, C.RIVA, { rev: t.rev, name: 'rivaldo-capture.png', data: b64(png({ text: '' })) });
  t = await ok('POST', `/api/tickets/${t.id}/attachments`, C.RIVA, { rev: t.rev, name: 'client.log', data: b64(Buffer.from(`21:04 user Rivaldo (${U.RIVA}) reconnect ok\n21:05 Departa joined\n`)) });
  t = await ok('PUT', `/api/tickets/${t.id}`, C.LEAD, { rev: t.rev, assignee: U.DEP });
  T.two = t.id;
  // Ticket 3: only active officers.
  t = await ok('POST', '/api/tickets', C.AWAY, { title: 'Tooltip typo', type: 'General Feedback', description: 'Awayne noticed a typo; Leadra agreed.' });
  T.three = t.id;
  oldTicketBackup = (await raw('/api/tickets/backup', C.LEAD)).buf;
  oldCoreExport = await ok('GET', '/api/export', C.LEAD);
});
after(async () => { if (G) await G.close(); });

// S3 (Decision 16, Q4): a confirmed demotion now starts the attribution window too (it was "never" before); leave of
// absence, outages and re-acceptance with the officer role still never anonymize.
test('grace period: kicks and departures are only pending; leave of absence, demotion and re-acceptance never anonymize', async () => {
  await ok('POST', '/api/admin/kick', C.LEAD, { basis: 'other', reviewed: true, ownerKey: U.RIVA, reason: 'left the team' });
  await ok('POST', '/api/admin/kick', C.LEAD, { basis: 'other', reviewed: true, ownerKey: U.BACK, reason: 'mistake' });
  G.setMember(GUILD, U.DEP, null);                                            // leaves the Discord server
  const today = new Date().toISOString().slice(0, 10);
  await ok('POST', '/api/leaves', C.AWAY, { from: today, to: today, reason: 'holiday' });   // on leave and offline from now on
  await ok('PUT', '/api/admin/officers', C.LEAD, { userIds: [] });             // Demotra is no longer an officer but stays a member
  const P1 = await until(async () => { const x = await ok('GET', '/api/tickets/privacy', C.LEAD); return x.people.some((p) => p.name === NICK.DEP && p.state === 'departed') && x; });
  const row = (n) => P1.people.find((p) => p.name === n);
  assert.equal(row('Rivaldo').state, 'kicked'); assert.ok(row('Rivaldo').due);
  assert.equal(row('Departa').state, 'departed'); assert.ok(row('Departa').due);
  assert.equal(row('Demotra').state, 'demoted'); assert.ok(row('Demotra').due, 'D16: a confirmed demotion starts the 14-day attribution window');
  const span = (r) => Date.parse(r.due) - Date.parse(r.since);
  for (const n of ['Rivaldo', 'Departa', 'Demotra']) assert.equal(span(row(n)), 14 * 86400e3, n + ': window = officerAttribution default (14 days)');
  assert.equal(row('Awayne'), undefined, 'an officer on leave is still an officer');
  assert.equal(P1.attributionDays, 14);
  assert.equal(P1.anonymized, 0);
  for (const p of P1.people) assert.ok(/^[a-f0-9]{64}$/.test(p.id) && !JSON.stringify(p).includes(U.RIVA) && !JSON.stringify(p).includes(U.DEP), 'no Discord IDs in the list');
  // Within the grace period nothing is anonymized.
  const one = await ok('GET', `/api/tickets/${T.one}`, C.LEAD);
  assert.ok(one.comments.some((c) => c.author === 'Rivaldo'));
  // Re-accepting the kicked officer cancels his pending anonymization.
  await ok('PUT', '/api/applications/60', C.LEAD, { decision: 'accept' });
  // S3: since S2 the kick is a privacy-lifecycle lock; it ends with the verified readmission at the next sign-in
  // (Decision 11), and the Ticket Center then sees an officer again and cancels the window.
  C.BACK = await loginAs('BACK', [OFFICER_ROLE]);
  const P2 = await until(async () => { const x = await ok('GET', '/api/tickets/privacy', C.LEAD); return !x.people.some((p) => p.name === 'Backus') && x; });
  assert.equal(P2.people.find((p) => p.name === 'Backus'), undefined, 'back in the guild with the officer role');
});

let coreBefore;
test('after the grace period former officers are "Not Available Officer" everywhere; active officers and other data stay unchanged', async () => {
  // Baseline: the full GuildHub data as the server holds it after a plain restart (GuildHub's own start-up
  // migrations are not part of this comparison), still within the grace period.
  await G.restart();
  coreBefore = coreView(await ok('GET', '/api/export', C.LEAD));
  await G.stop();
  expireWindows(['RIVA', 'DEP']);                                // S3: the 14-day window of the two former officers has passed
  // A Discord outage that makes role checks stale must not count either: start with failing lookups and a tiny staleness window.
  G.fake.state.memberFail = { mode: '500' };
  await G.start({ ROLE_MAX_STALE_MINUTES: '0.01' });
  await new Promise((r) => setTimeout(r, 1500));
  let s = await ok('GET', `/api/tickets/${T.three}`, C.LEAD);
  assert.equal(s.createdBy, 'Awayne', 'stale role check during an outage: not anonymized');
  G.fake.state.memberFail = null;
  await G.restart();
  assert.deepEqual(coreView(await ok('GET', '/api/export', C.LEAD)), coreBefore, 'members, events, attendance, points, loot, leaves, applications, settings and accounts unchanged');

  const one = await ok('GET', `/api/tickets/${T.one}`, C.LEAD);
  // r8 item 12: the former officers' notes and the free text that mentioned them are flagged for the administrator's
  // free-text review and withheld from the officer view until then; Leadra (administrator) reads them in the review.
  const rv1 = await ok('GET', `/api/tickets/review/${T.one}/text`, C.LEAD);
  const byAuthor = Object.fromEntries(rv1.comments.map((c) => [c.text, c]));
  assert.equal(byAuthor['Note from Not Available Officer: checked.'] ? 'x' : '', 'x', 'name inside the note text replaced too');
  assert.ok(one.comments.filter((c) => c.author === P.ANON).every((c) => c.withheld), 'r8 item 12: withheld from officers');
  assert.equal(one.comments.filter((c) => c.author === P.ANON).length, 2);
  assert.ok(one.comments.filter((c) => c.author === P.ANON).every((c) => c.anonymized && !c.mine));
  for (const k of ['AWAY', 'BACK', 'DEMO', 'LEAD']) assert.ok(one.comments.some((c) => c.author === NICK[k] && c.text === `Note from ${NICK[k]}: checked.`), 'active ' + k + ' unchanged');
  assert.equal(one.createdBy, 'Leadra');
  assert.deepEqual(one.assignee, { key: null, name: P.ANON, anonymized: true });
  assert.equal(rv1.fields.description, `${P.ANON} saw it first, ${P.ANON} has the log. ${P.ANON} confirmed on TEST.`);
  assert.equal(rv1.fields.diagnostics, `requested by ${P.ANON} (${P.ANON})`);
  assert.equal(one.steps, '1. Start session\n2. Reconnect', 'technical content kept');
  assert.ok(one.history.some((h) => h.action === 'Assigned to ' + P.ANON));
  assert.ok(one.history.some((h) => h.author === 'System' && /former officer was anonymized/.test(h.action)));
  assert.ok(one.history.filter((h) => h.author === 'Leadra').length >= 2, 'history of active officers kept');

  const two = await ok('GET', `/api/tickets/${T.two}`, C.LEAD);
  assert.equal(two.createdBy, P.ANON); assert.equal(two.assignee.name, P.ANON);
  assert.equal(two.attachments[0].name, `${P.ANON}-capture.png`.replace(P.ANON, P.ANON));
  assert.ok(two.attachments.every((a) => a.by === P.ANON));
  assert.equal(two.attachments.find((a) => a.kind === 'image').review, 'pending');
  // S3 (Decision 17): the log is restricted for officers until the administrator review; the stored file is checked.
  const logAtt = two.attachments.find((a) => a.kind === 'log');
  assert.equal(logAtt.review, 'pending'); assert.equal((await raw(`/api/tickets/${T.two}/attachments/${logAtt.id}`, C.LEAD)).status, 403);
  const log = fs.readFileSync(path.join(G.dir, 'ticket-files', T.two, logAtt.id + '.log'), 'utf8');
  assert.equal(log, `21:04 user ${P.ANON} (${P.ANON}) reconnect ok\n21:05 ${P.ANON} joined\n`);
  const three = await ok('GET', `/api/tickets/${T.three}`, C.LEAD);
  assert.equal(three.createdBy, 'Awayne'); assert.equal(three.description, 'Awayne noticed a typo; Leadra agreed.', 'tickets of active officers untouched');
  assert.ok(!three.history.some((h) => h.author === 'System'));

  // Stored data: no name, username, Discord ID or avatar of the former officers anywhere in the Ticket Center files.
  const stored = fs.readFileSync(path.join(G.dir, 'tickets.json'), 'utf8') + fs.readFileSync(path.join(G.dir, 'ticket-privacy.json'), 'utf8')
    + fs.readdirSync(path.join(G.dir, 'ticket-files'), { recursive: true }).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(G.dir, 'ticket-files', f), 'utf8')).join('');
  for (const k of FORMER) for (const s of [U[k], NICK[k], usernameOf(k)]) assert.ok(!stored.includes(s), `${s} removed from Ticket Center storage`);
  assert.ok(stored.includes('Leadra') && stored.includes(U.LEAD), 'active officers are kept');
  // Profile images: never stored or sent by the Ticket Center (Discord avatar hash of every test account is "abc123").
  const listing = JSON.stringify([await ok('GET', '/api/tickets', C.LEAD), one, two, three, await ok('GET', '/api/tickets/privacy', C.LEAD)]);
  assert.ok(!stored.includes('abc123') && !listing.includes('abc123') && !/cdn\.discordapp|avatars\//.test(stored + listing));
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'tickets.js'), 'utf8');
  assert.doesNotMatch(ui, /cdn\.discordapp|avatars\/|\.avatar\b/, 'the page shows initials or a neutral icon, never profile pictures');
  assert.match(ui, /tc-avatar-anon/);
  for (const k of FORMER) assert.ok(!listing.includes(U[k]) && !listing.includes(NICK[k]));
  // The audit entry records that it happened, not who it was.
  const audit = readJson('db.json').auditLog || [];
  await G.restart();
  const entries = (readJson('db.json').auditLog || audit).filter((e) => e.action === 'ticket.privacy.anonymize');
  assert.equal(entries.length, 2);
  for (const k of FORMER) assert.ok(!JSON.stringify(entries).includes(U[k]) && !JSON.stringify(entries).includes(NICK[k]));
  // The core GuildHub account records are governed by the existing kick/departure rules and are not changed here.
  const core = readJson('db.json');
  assert.equal(core.users[U.RIVA].name, 'Rivaldo'); assert.equal(core.users[U.RIVA].kicked, true);
});

// r9 item 10 (INS-026 Option A): the shareable export carries technical fields only, never people (was: "Not Available
// Officer" / "Officer A" in Reported by, Assignee and note headers), never attachments (was: the reviewed screenshot was
// exported again), and it is BLOCKED while anonymized free text awaits the privacy review (was: exported with the
// withheld marker). Kept: no name or ID of a former officer in any export output; restricted files counted as withheld;
// the screenshot review flow itself.
test('ZIP export after anonymization: no names or IDs; screenshots wait for a privacy review', async () => {
  let two = await ok('GET', `/api/tickets/${T.two}`, C.LEAD);
  const pv = await ok('GET', `/api/tickets/${T.two}/export-preview`, C.LEAD);
  // S3 (Decision 17): screenshot AND log are restricted until the administrator review, so both are withheld.
  assert.equal(pv.withheld, 2); assert.equal(pv.screenshots, 0);
  const outputs = [JSON.stringify(pv)];
  const r2 = await raw(`/api/tickets/${T.two}/download?rev=${two.rev}`, C.LEAD);
  // the anonymized description is flagged free text awaiting review: blocked, no override
  assert.equal(pv.blocked, true); assert.deepEqual(pv.reasons, [{ field: 'description', kind: 'free text awaiting privacy review' }]);
  assert.equal(r2.status, 409);
  outputs.push(r2.buf);
  const one = await ok('GET', `/api/tickets/${T.one}`, C.LEAD);
  const pv1 = await ok('GET', `/api/tickets/${T.one}/export-preview`, C.LEAD);
  const r1 = await raw(`/api/tickets/${T.one}/download?rev=${one.rev}`, C.LEAD);
  outputs.push(JSON.stringify(pv1), r1.buf);
  // r8 item 12 + INS-026: the anonymized notes are flagged free text; with flagged text pending, nothing is exported.
  assert.equal(pv1.blocked, true); assert.equal(r1.status, 409);
  assert.ok(pv1.reasons.every((r) => r.kind === 'free text awaiting privacy review'));
  const all = outputs.map((b) => b.toString()).join('\n');
  for (const k of FORMER) for (const s of [U[k], NICK[k], usernameOf(k)]) assert.ok(!all.includes(s), s + ' not in exports');
  // The administrator reviews the screenshot and keeps it - still never part of the external-AI export.
  const img = two.attachments.find((a) => a.kind === 'image');
  assert.equal((await api('POST', `/api/tickets/${T.two}/attachments/${img.id}/review`, C.LEAD, { rev: two.rev - 1 })).status, 409, 'stale revision');
  two = await ok('POST', `/api/tickets/${T.two}/attachments/${img.id}/review`, C.LEAD, { rev: two.rev });
  assert.equal(two.attachments.find((a) => a.id === img.id).review, 'reviewed');
  assert.equal((await api('POST', `/api/tickets/${T.two}/attachments/${img.id}/review`, C.LEAD, { rev: two.rev })).status, 409, 'nothing left to review');
  assert.equal((await api('POST', `/api/tickets/${T.two}/attachments/${img.id}/review`, C.MEM, { rev: two.rev })).status, 403, 'members cannot review');
  const pv3 = await ok('GET', `/api/tickets/${T.two}/export-preview`, C.LEAD);
  assert.equal(pv3.screenshots, 0, 'INS-026: attachments are never exported, reviewed or not');
  assert.equal((await raw(`/api/tickets/${T.two}/download?rev=${two.rev}`, C.LEAD)).status, 409, 'still blocked by the pending free-text review');
});

test('restores: older ticket backups and an older GuildHub backup do not bring a removed identity back', async () => {
  const check = async (label) => {
    const stored = fs.readFileSync(path.join(G.dir, 'tickets.json'), 'utf8')
      + fs.readdirSync(path.join(G.dir, 'ticket-files'), { recursive: true }).filter((f) => f.endsWith('.log') && !f.includes('.unreferenced')).map((f) => fs.readFileSync(path.join(G.dir, 'ticket-files', f), 'utf8')).join('');
    const seen = JSON.stringify([await ok('GET', '/api/tickets', C.LEAD), await ok('GET', `/api/tickets/${T.one}`, C.LEAD), await ok('GET', `/api/tickets/${T.two}`, C.LEAD)]);
    for (const k of FORMER) for (const s of [U[k], NICK[k], usernameOf(k)]) assert.ok(!stored.includes(s) && !seen.includes(s), `${label}: ${s} came back`);
    assert.ok(seen.includes('Awayne') && seen.includes('Leadra'), label + ': active officers still shown');
  };
  const restoreTickets = () => {
    const z = readZip(oldTicketBackup);
    for (const [name, data] of z) { const rel = name.replace(/^guildhub-tickets\//, ''); fs.mkdirSync(path.dirname(path.join(G.dir, rel)), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(G.dir, rel), data, { mode: 0o600 }); }
  };
  // 1. Ticket backup from before the anonymization put back while the server is stopped.
  await G.stop(); restoreTickets(); await G.start();
  await check('old ticket backup');
  // 2. Same, and the marker file lost as well: the current (ledger-backed) kick and departure still apply.
  // S3 (Decision 16): the attribution window is recomputed from the authoritative loss time (Security Ledger kick
  // time / privacy-store lock time), never restarted; the test moves its end into the past as above.
  const P0 = await ok('GET', '/api/tickets/privacy', C.LEAD);
  await G.stop(); restoreTickets(); fs.rmSync(path.join(G.dir, 'ticket-privacy.json')); await G.start();
  const P1 = await ok('GET', '/api/tickets/privacy', C.LEAD);
  for (const n of ['Rivaldo', 'Departa']) { const r1 = P1.people.find((p) => p.name === n); assert.ok(r1 && r1.due, n + ' window recomputed'); assert.ok(!P0.people.some((p) => p.name === n), n + ' was anonymized before'); assert.ok(Date.parse(r1.due) - Date.parse(r1.since) === 14 * 86400e3); }
  await G.stop(); expireWindows(['RIVA', 'DEP']); await G.start();
  await check('old ticket backup without marker file');
  // 3. GuildHub database backup from before the kick: the Security Ledger keeps the kick, tickets stay anonymized.
  const r = await G.api('POST', '/api/import', { cookie: C.LEAD, body: oldCoreExport });
  assert.equal(r.status, 200, r.text);
  const core = await ok('GET', '/api/export', C.LEAD);
  assert.equal(core.users[U.RIVA].kicked, true, 'kick survives the database restore (Security Ledger policy)');
  await check('old GuildHub backup');
  await G.restart();
  await check('after restart');
});

test('manual anonymization: allowed for people who are no longer officers, refused for active officers and non-officers', async () => {
  const P1 = await ok('GET', '/api/tickets/privacy', C.LEAD);
  const demo = P1.people.find((p) => p.name === 'Demotra');
  // S3: the restore test above lost ticket-privacy.json together with an older ticket backup. A demotion is recorded
  // nowhere else (unlike kicks/locks), so its window is gone and Demotra is a plain member again (documented gap).
  assert.equal(demo.state, 'member');
  assert.equal((await api('POST', '/api/tickets/privacy/anonymize', C.MEM, { id: demo.id, confirm: true })).status, 403, 'members cannot');
  assert.equal((await api('POST', '/api/tickets/privacy/anonymize', C.LEAD, { id: demo.id })).status, 400, 'needs confirmation');
  assert.equal((await api('POST', '/api/tickets/privacy/anonymize', C.LEAD, { id: P.hashKey(U.AWAY), confirm: true })).status, 409, 'active officer refused');
  assert.equal((await api('POST', '/api/tickets/privacy/anonymize', C.LEAD, { id: P.hashKey(U.LEAD), confirm: true })).status, 400, 'not yourself');
  assert.equal((await api('POST', '/api/tickets/privacy/anonymize', C.LEAD, { id: 'f'.repeat(64), confirm: true })).status, 404);
  const res = await ok('POST', '/api/tickets/privacy/anonymize', C.LEAD, { id: demo.id, confirm: true });
  assert.equal(res.tickets, 1);
  const one = await ok('GET', `/api/tickets/${T.one}`, C.LEAD);
  assert.ok(!JSON.stringify(one).includes('Demotra'));
  assert.ok(one.comments.some((c) => c.author === 'Awayne') && one.comments.some((c) => c.author === 'Backus'));
  const P2 = await ok('GET', '/api/tickets/privacy', C.LEAD);
  assert.equal(P2.anonymized, 3);
  assert.equal(P2.people.find((p) => p.name === 'Demotra'), undefined);
});
