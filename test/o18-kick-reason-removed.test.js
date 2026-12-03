'use strict';
// O18 (owner decision 2026-11-30): the optional free-text kick reason is no longer stored or logged ANYWHERE (db, audit,
// logs, notifications, Security Ledger). Only the basis category and the review confirmation are stored
// (users{K}.kickDecision = {reviewed:true, basis}). The server ignores/strips a submitted `reason` and never echoes it;
// the UI no longer offers the field (the C05 review dialog is otherwise unchanged). Existing stored free-text reasons
// (users{K}.kickReason, `player.kick` audit descriptions) are removed by the startup/restore migration: privacy-safe,
// idempotent, audited by count only. Fictional people and IDs, fake Discord, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { startGuild } = require('./hf2-helpers');

const ROOT = path.join(__dirname, '..');
const GUILD = '111111111111111111', ROLE = '900000000000000001';
const id = (n) => '48000000000000' + String(n).padStart(4, '0');
const U = { ADM: id(1), OFF: id(2), T1: id(3), T2: id(4), OLD1: id(5), OLD2: id(6), OLD3: id(7), IMP: id(8) };
const MARK = 'Zq-o18-reason-marker';           // free text that must never be stored, echoed or logged
const SUFFIX = '. They can no longer sign in normally and will be sent to re-apply.';
const joinedAt = new Date(Date.now() - 200 * 864e5).toISOString();
const char = (mid, owner, name, active = true) => ({ id: mid, owner, name, role: 'DPS', rank: 'Member', active, joinedAt, builds: [] });
const at = (d) => new Date(Date.now() - d * 864e5).toISOString();
const oldUser = (key, name, extra) => ({ id: key, name, username: name.toLowerCase(), role: 'applicant', kicked: true, kickedAt: at(3), kickedBy: 'Officer Ode', ...extra });
const auditRow = (n, action, description, extra = {}) => ({ id: n, at: at(2), byKey: U.OFF, byName: 'Officer Ode', action, targetType: 'player', targetId: '', targetName: '', description, before: null, after: null, ...extra });
// Pre-O18 data: two stored reasons, one empty-string reason, kick audit rows with a reason, a reason truncated at 400
// characters, a reason-free kick row and an unrelated row with parentheses (both must stay byte-identical).
const SEED_AUDIT = [
  auditRow(50, 'player.kick', `Officer Ode kicked Olda (${MARK} one: health details)${SUFFIX}`, { targetId: U.OLD1, targetName: 'Olda' }),
  auditRow(51, 'player.kick', `Officer Ode kicked Olbe (${MARK} two ${'x'.repeat(380)}`.slice(0, 400), { targetId: U.OLD2, targetName: 'Olbe' }),
  auditRow(52, 'player.kick', `Officer Ode kicked Olce${SUFFIX}`, { targetId: U.OLD3, targetName: 'Olce' }),
  auditRow(53, 'member.update', 'Officer Ode renamed (Olda) to (Olde).', { targetType: 'member', targetId: '20', targetName: 'Olda' }),
];
let G; const C = {};

function* filesUnder(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* filesUnder(p); else if (e.isFile()) yield p;
  }
}
// Every byte GuildHub keeps on disk (db.json, Security Ledger journal/snapshots/archives, privacy store, logs).
function diskContains(needle) {
  const hits = [];
  for (const f of filesUnder(G.dir)) {
    let buf = fs.readFileSync(f);
    if (f.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { /* not gzip */ } }
    if (buf.includes(needle)) hits.push(path.relative(G.dir, f));
  }
  return hits;
}
const readDb = () => JSON.parse(fs.readFileSync(path.join(G.dir, 'db.json'), 'utf8'));
const exported = async () => { const r = await G.api('GET', '/api/export', { cookie: C.ADM }); assert.equal(r.status, 200, r.text); return r.json; };
const settle = async () => { await new Promise((r) => setTimeout(r, 700)); };

before(async () => {
  G = await startGuild({ seed: { nextId: 100, members: [char(10, U.T1, 'Tarn'), char(11, U.T2, 'Tova'), char(20, U.OLD1, 'Olda', false), char(21, U.OLD2, 'Olbe', false), char(22, U.OLD3, 'Olce', false)],
    users: { [U.OLD1]: oldUser(U.OLD1, 'Olda', { kickReason: MARK + ' one: health details' }), [U.OLD2]: oldUser(U.OLD2, 'Olbe', { kickReason: MARK + ' two' }), [U.OLD3]: oldUser(U.OLD3, 'Olce', { kickReason: '' }) },
    auditLog: SEED_AUDIT, events: [], points: [], leaves: [], applications: [], warnings: [], settings: { officerUserIds: [], branding: {} } },
  secret: 'o18-secret-not-real', guild: GUILD,
  env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_ADMIN_USER_IDS: U.ADM, DISCORD_OFFICER_USER_IDS: U.ADM } });
  C.ADM = await G.login(U.ADM, []); C.OFF = await G.login(U.OFF, [ROLE]);
  C.T1 = await G.login(U.T1, []); C.T2 = await G.login(U.T2, []);
});
after(async () => { if (G) await G.close(); });

test('O18 migration: stored free-text kick reasons are removed from db and audit at startup, counted once, nothing else touched', async () => {
  await settle();
  const db = readDb();
  for (const k of [U.OLD1, U.OLD2, U.OLD3]) {
    assert.equal(Object.hasOwn(db.users[k], 'kickReason'), false, `users[${k}].kickReason removed`);
    assert.equal(db.users[k].kicked, true, 'the kick itself is kept');
  }
  const row = (n) => db.auditLog.find((e) => e.id === n);
  assert.equal(row(50).description, `Officer Ode kicked Olda${SUFFIX}`);
  assert.equal(row(51).description, `Officer Ode kicked Olbe${SUFFIX}`, 'a truncated reason is removed too');
  assert.equal(row(52).description, SEED_AUDIT[2].description, 'a reason-free kick row is unchanged');
  assert.deepEqual(row(53), SEED_AUDIT[3], 'unrelated audit rows are unchanged');
  for (const n of [50, 51]) for (const f of ['id', 'at', 'byKey', 'byName', 'action', 'targetType', 'targetId', 'targetName']) assert.equal(row(n)[f], SEED_AUDIT[n - 50][f], `row ${n}.${f} kept`);
  const scrub = db.auditLog.filter((e) => e.action === 'privacy.kick-reason-scrub');
  assert.equal(scrub.length, 1, 'audited once');
  assert.deepEqual(scrub[0].after, { users: 3, auditEntries: 2 }, 'audited by count only');
  assert.doesNotMatch(JSON.stringify(scrub[0]), /Zq-o18|Olda|Olbe|Olce/, 'the scrub audit entry names no person and no reason');
  assert.deepEqual(diskContains(MARK), [], 'no stored reason anywhere on disk');
  assert.doesNotMatch(G.logs.join(''), new RegExp(MARK), 'not logged');
});

test('O18 migration is idempotent: a restart changes nothing and audits nothing again', async () => {
  await settle();
  const before = fs.readFileSync(path.join(G.dir, 'db.json'), 'utf8');
  await G.restart();
  C.ADM = await G.login(U.ADM, []); C.OFF = await G.login(U.OFF, [ROLE]); C.T1 = await G.login(U.T1, []); C.T2 = await G.login(U.T2, []);
  await settle();
  const db = readDb();
  assert.equal(db.auditLog.filter((e) => e.action === 'privacy.kick-reason-scrub').length, 1, 'no second scrub entry');
  const strip = (d) => JSON.stringify(d.auditLog.filter((e) => /^player\.kick$/.test(e.action)));
  assert.equal(strip(db), strip(JSON.parse(before)), 'kick audit rows unchanged by the second start');
});

test('O18 route: a submitted free-text reason is ignored - not stored, not audited, not echoed, not logged; only basis + confirmation are kept', async () => {
  const r = await G.api('POST', '/api/admin/kick', { cookie: C.OFF, body: { ownerKey: U.T1, basis: 'conduct', reviewed: true, reason: MARK + ' new: private matter' } });
  assert.equal(r.status, 200, r.text);
  assert.doesNotMatch(r.text, new RegExp(MARK), 'not echoed');
  const ex = await exported();
  assert.equal(ex.users[U.T1].kicked, true);
  assert.deepEqual(ex.users[U.T1].kickDecision, { reviewed: true, basis: 'conduct' });
  assert.equal(Object.hasOwn(ex.users[U.T1], 'kickReason'), false, 'no kickReason field at all');
  const a = await G.api('GET', '/api/admin/audit?action=player.kick&limit=200', { cookie: C.ADM });
  const mine = a.json.entries.find((e) => e.targetId === U.T1);
  assert.ok(mine, 'the kick is audited');
  assert.equal(mine.description, `${mine.byName} kicked ${mine.targetName}${SUFFIX}`, 'fixed text, no reason');
  // Other shapes of `reason` are ignored the same way and never change the outcome.
  const r2 = await G.api('POST', '/api/admin/kick', { cookie: C.ADM, body: { ownerKey: U.T2, basis: 'rules', reviewed: true, reason: { x: MARK }, kickReason: MARK, note: MARK } });
  assert.equal(r2.status, 200, r2.text);
  assert.doesNotMatch(r2.text, new RegExp(MARK));
  assert.deepEqual((await exported()).users[U.T2].kickDecision, { reviewed: true, basis: 'rules' });
  await settle();
  assert.deepEqual(diskContains(MARK), [], 'nothing on disk (db, ledger, privacy store) carries the reason');
  assert.doesNotMatch(G.logs.join(''), new RegExp(MARK), 'not logged');
  assert.equal(JSON.stringify(G.fake.state).includes(MARK), false, 'never sent to Discord (no notification carries it)');
});

test('O18 restore: a backup with stored kick reasons is scrubbed by the import migration and audited by count', async () => {
  const ex = await exported();
  ex.users[U.IMP] = oldUser(U.IMP, 'Impa', { kickReason: MARK + ' imported' });
  ex.auditLog.push(auditRow(9000, 'player.kick', `Officer Ode kicked Impa (${MARK} imported)${SUFFIX}`, { targetId: U.IMP, targetName: 'Impa' }));
  const before = ex.auditLog.filter((e) => e.action === 'privacy.kick-reason-scrub').length;
  const r = await G.api('POST', '/api/import', { cookie: C.ADM, body: ex });
  assert.equal(r.status, 200, r.text);
  const after = await exported();
  assert.equal(Object.hasOwn(after.users[U.IMP], 'kickReason'), false);
  assert.equal(after.auditLog.find((e) => e.id === 9000).description, `Officer Ode kicked Impa${SUFFIX}`);
  const scrubs = after.auditLog.filter((e) => e.action === 'privacy.kick-reason-scrub');
  assert.equal(scrubs.length, before + 1);
  assert.deepEqual(scrubs[scrubs.length - 1].after, { users: 1, auditEntries: 1 });
  await settle();
  assert.deepEqual(diskContains(MARK), [], 'the restored reason never reaches disk');
});

test('O18 UI: the kick review dialog no longer offers or sends a free-text reason (the C05 review dialog is otherwise unchanged)', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const dlgStart = app.indexOf('<form data-form="kick-review"'), dlg = app.slice(dlgStart, app.indexOf('</form>', dlgStart));
  assert.ok(dlgStart > 0);
  assert.doesNotMatch(dlg, /name="reason"|kr-reason/, 'no free-text field in the dialog');
  assert.match(dlg, /name="basis"/); assert.match(dlg, /name="reviewed"/); assert.match(dlg, /Decide later/);
  const form = app.slice(app.indexOf("FORMS['kick-review']"), app.indexOf('};', app.indexOf("FORMS['kick-review']")));
  assert.doesNotMatch(form, /reason/, 'the submit sends no reason');
  assert.match(form, /basis, reviewed: true/);
  // Server: the route reads no free text from the body and writes no kickReason.
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const s = src.indexOf("route('POST', '/api/admin/kick'"), body = src.slice(s, src.indexOf('}, { officer: true });', s));
  assert.doesNotMatch(body, /body\.reason|kickReason\s*=/);
});
