'use strict';
// Decision 14 + K4 Backup Reconciliation engine (server-reconcile.js) on the lifecycle v2 and the stub store.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBackupReconciliation } = require('../server-reconcile');
const { createMembershipReconcile } = require('../membership-reconcile');
const { P, Q, O, T0, DAY, fixtureDb, leftovers, harness } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const R = '300000000000000021', S = '300000000000000022';
const decideOn = (h) => (key) => {
  const rec = h.state.db.users[key];
  if (!rec) return null;
  if (rec.kicked) return { role: 'applicant', kicked: true };
  const roles = (rec.discordRoles || []).map(String);
  return { role: roles.includes('9') ? 'officer' : rec.inGuild === true && (rec.accepted === true || roles.includes('1')) ? 'member' : 'applicant', kicked: false };
};
function setup({ outage = false } = {}) {
  const h = harness();
  const st = h.state.db.settings; st.coachUserIds = []; st.officerUserIds = []; st.allianceAccess.officerUserIds = []; h.state.db.guestCoaches = [];
  h.state.db.users[S] = { id: S, name: 'Stays Steve', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'] };
  h.state.db.members.push({ id: 41, owner: S, name: 'Stevechar', active: true, builds: [] });
  const discord = { botEnabled: true, cfg: { guildId: GUILD }, outage, members: { [S]: ['1'], [O]: ['9'] }, bans: [],
    listGuildMembersPage: async () => (discord.outage ? { ok: false, kind: 'error' } : { ok: true, members: Object.entries(discord.members).map(([id, roles]) => ({ id, roles })), last: true }),
    listGuildBansPage: async () => (discord.outage ? { ok: false, kind: 'error' } : { ok: true, ids: discord.bans, last: true }), guildMember: async () => ({ ok: false, kind: 'error' }), guildBan: async () => ({ ok: false, kind: 'error' }) };
  const membership = createMembershipReconcile({ discord, getDb: () => h.state.db, privacy: h.lc, decide: decideOn(h), now: h.now, log: { log() {}, warn() {}, error() {} }, pageDelayMs: 0, perUserDelayMs: 0 });
  const audits = [];
  const engine = createBackupReconciliation({ store: h.store, privacy: h.lc, membership, getDb: () => h.state.db, now: h.now, log: { log() {}, warn() {}, error() {} }, decide: decideOn(h), audit: (u, action, t, text) => audits.push({ action, text }) });
  return { h, discord, engine, audits };
}
// The "old backup": P (later erased), Q (later banned), O (later departed), R (unknown to the live db), S (current).
async function scenario(x) {
  const { h } = x;
  const backup = JSON.parse(JSON.stringify(h.state.db));
  backup.users[R] = { id: R, name: 'Restored Rhea', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'] };
  backup.members.push({ id: 42, owner: R, name: 'Rheachar', active: true, builds: [] });
  await h.lc.requestErasure(P, { trigger: 'request' });         // erased after the backup
  h.lc.applyDiscordBan(Q); x.discord.bans = [Q];                // banned (in Discord) after the backup
  delete x.discord.members[O];                                  // O left the Discord server
  h.state.db.users[O].inGuild = false; h.lc.lockAccount(O, { reason: 'departure' });   // departed after the backup (lock time trustworthy)
  const lockedAtO = h.store.lockOf(h.store.ref(O)).lockedAt;
  h.advance(DAY);
  // /api/import order: begin (durable pending) -> privacy.reconcile -> publish
  const liveUsers = h.state.db.users;
  const cand = JSON.parse(JSON.stringify(backup));
  x.engine.begin(cand, { trigger: 'import', liveUsers });
  h.lc.reconcile(cand, { currentAccounts: Object.keys(liveUsers), liveUsers });
  h.state.db = cand;
  x.engine.afterCommit();
  return { lockedAtO };
}

test('begin: known tombstones and bans are applied automatically; unknown restored accounts are restricted until verified', async () => {
  const x = setup();
  await scenario(x);
  const { h, engine } = x;
  assert.deepEqual(leftovers(h.state.db), [], 'erased person removed again automatically');
  assert.equal(h.lc.accessState(Q), 'banned');
  assert.ok(h.state.db.members.filter((m) => m.owner === Q).every((m) => !m.active), 'banned data locked in the restored copy');
  assert.equal(h.lc.accessState(O), 'locked');
  assert.equal(h.lc.accessState(R), 'locked', 'restored unknown account restricted (admin-only)');
  assert.equal(h.lc.sessionAllowed(R, h.now() + 1), false);
  assert.match(h.lc.loginGate(R, { inGuild: false, role: 'applicant' }).refuse, /being checked/);
  assert.equal(h.state.db.members.find((m) => m.id === 42).active, false, 'restored data hidden from normal processing');
  assert.equal(h.lc.accessState(S), 'active', 'current accounts keep working');
  const st = engine.status();
  assert.equal(st.pending, true); assert.equal(st.trigger, 'import');
  assert.ok(st.counts.autoApplied >= 2);
  assert.ok(!JSON.stringify(h.store.reconciliation()).includes(R), 'store holds refs only');
});

test('Discord outage is unavailable evidence, never a conflict; the next successful check verifies eligible people without manual review', async () => {
  const x = setup({ outage: true });
  await scenario(x);
  const { h, engine, discord } = x;
  const r1 = await engine.check({ force: true });
  assert.equal(r1.discord, 'unavailable');
  let st = engine.status();
  const rhea = st.items.find((i) => i.name === 'Restored Rhea');
  assert.equal(rhea.status, 'unavailable');
  assert.ok(!st.items.some((i) => i.status === 'conflict' && i.reasons.some((r) => r.code === 'discord-unavailable')));
  assert.equal(h.lc.eligibility(R), 'unknown', 'attendance finalization defers instead of excluding');
  discord.outage = false; discord.members[R] = ['1'];
  h.advance(DAY);
  await engine.check({ force: true });
  st = engine.status();
  assert.equal(st.discord, 'complete');
  assert.ok(!st.items.some((i) => i.name === 'Restored Rhea'), 'verified: no routine manual review');
  assert.equal(h.lc.accessState(R), 'active');
  assert.equal(h.state.db.members.find((m) => m.id === 42).active, true, 'restored data back in normal processing');
});

test('conflicts with reasons; delete / remaining retention (trustworthy time only, never restarted) / bounded review; audited without personal detail', async () => {
  const x = setup();
  const { lockedAtO } = await scenario(x);
  const { h, engine, audits } = x;
  await engine.check({ force: true });                       // R is not in the Discord member list
  const st = engine.status();
  const by = (name) => st.items.find((i) => i.name === name);
  const rhea = by('Restored Rhea'), olga = st.items.find((i) => i.reasons.some((r) => r.code === 'locked'));
  assert.deepEqual(rhea.reasons.map((r) => r.code).sort(), ['not-member', 'unverified']);
  assert.equal(st.counts.conflicts, 3);
  assert.deepEqual(olga.options, ['delete', 'retain', 'review']);
  assert.equal(olga.lockedAt, new Date(lockedAtO).toISOString());
  assert.deepEqual(rhea.options, ['delete', 'review'], 'no remaining retention without a trustworthy lock time');
  await assert.rejects(engine.resolve(rhea.id, 'retain'), (e) => e.status === 409);
  await assert.rejects(engine.resolve(rhea.id, 'review', { days: 15 }), (e) => e.status === 400, 'review bounded by memberData (14)');
  const rev = await engine.resolve(rhea.id, 'review', { days: 7 });
  assert.equal(rev.eraseAfter, h.now() + 7 * DAY);
  const ret = await engine.resolve(olga.id, 'retain');
  assert.equal(ret.eraseAfter, lockedAtO + 14 * DAY, 'remaining retention from the ORIGINAL lock time');
  const qItem = engine.status().items.find((i) => i.reasons.some((r) => r.code === 'banned'));
  await engine.resolve(qItem.id, 'delete');
  assert.ok(!h.state.db.users[Q], 'deleted now'); assert.ok(h.store.ban(h.store.ref(Q)), 'ban enforcement kept');
  h.advance(7 * DAY + 1);
  await h.lc.tick();
  assert.ok(!h.state.db.users[R], 'bounded review ended in deletion');
  h.advance(7 * DAY);
  await h.lc.tick();
  assert.ok(!h.state.db.users[O], 'remaining retention ended at the original deadline');
  const s = JSON.stringify(audits);
  for (const v of [R, Q, O, 'Rhea', 'Olga']) assert.ok(!s.includes(v), v);
  assert.deepEqual(audits.map((a) => a.action).sort(), ['privacy.reconcile.delete', 'privacy.reconcile.retain', 'privacy.reconcile.review']);
});

test('an expired period is never restarted: remaining retention on an expired lock deletes at once', async () => {
  const x = setup();
  await scenario(x);
  const { h, engine } = x;
  h.advance(20 * DAY);
  const item = engine.status().items.find((i) => i.reasons.some((r) => r.code === 'locked'));
  const r = await engine.resolve(item.id, 'retain');
  assert.equal(r.resolution, 'delete'); assert.equal(r.expired, true);
  assert.ok(!h.state.db.users[O]);
});

test('confirmed bulk delete removes every conflicting record; finish keeps unresolved records locked (bounded) and ends the pending state', async () => {
  const x = setup();
  await scenario(x);
  const { h, engine } = x;
  await engine.check({ force: true });
  const out = await engine.bulkDelete({});
  assert.equal(out.deleted, 3);
  assert.ok(!h.state.db.users[R] && !h.state.db.users[O] && !h.state.db.users[Q]);
  assert.equal(engine.status().counts.conflicts, 0);
  const fin = engine.finish({});
  assert.equal(fin.finished, true);
  assert.equal(engine.status().pending, false);
  assert.equal(h.store.reconciliation(), null);
  const y = setup({ outage: true });
  await scenario(y);
  await y.engine.check({ force: true });
  // Owner clarification Q5 (2026-11-25) supersedes the earlier "finish during an outage locks everything for review":
  // Confirm & Continue stays blocked until the membership reconciliation completed; nothing is locked or deleted by it.
  assert.throws(() => y.engine.finish({}), (e) => e.status === 409 && e.code === 'reconciliation-incomplete');
  assert.equal(y.engine.status().pending, true, 'restore stays pending (restricted) during the outage');
  assert.ok(y.h.state.db.users[R], 'nothing deleted because Discord is unavailable');
  assert.equal(y.h.store.lockOf(y.h.store.ref(O)).reason, 'departure', 'an existing lock keeps its earlier deadline');
});

test('a verified sign-in of a restricted restored account resolves it (no manual review for eligible people)', async () => {
  const x = setup({ outage: true });
  await scenario(x);
  const { h } = x;
  const gate = h.lc.loginGate(R, { inGuild: true, role: 'member' });
  assert.equal(gate.refuse, undefined);
  assert.equal(h.lc.accessState(R), 'active');
  assert.equal(h.state.db.members.find((m) => m.id === 42).active, true);
  void T0; void fixtureDb;
});
