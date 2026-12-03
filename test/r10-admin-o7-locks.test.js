'use strict';
// Remediation r10, item 6 (O7): (a) a later REVIEW lock is no longer masked by an existing departure lock of equal rank -
// the store records it (sticky `review` flag), lockReasons() reports every reason, and an allowlisted admin with such a
// lock is refused; (b) a departure-locked allowlisted admin is checked LIVE against the Discord ban list at most every 60 s
// (the admin live-check interval); a ban refuses, and an undeterminable ban status refuses (fail closed). Fictional IDs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { openLedger } = require('../security-ledger');
const { extract } = require('../security-state');
const { openPrivacyStore } = require('../privacy-store');
const { createAdminAuth } = require('../admin-auth');

const ADM = '799000000000000001';
test('r10 item 6 (store): a review lock on top of a departure lock is recorded, not masked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-r10-lock-')), dir = path.join(root, 'ledger');
  fs.mkdirSync(dir, { mode: 0o700 });
  const init = { policy: extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } };
  let clock = 1_800_000_000_000;
  const quiet = { error() {}, warn() {}, log() {} };
  let l = openLedger({ dir, binding: path.join(root, 'binding.json'), initial: init, allowBootstrap: true });
  try {
    let st = openPrivacyStore({ dir, ledger: l, now: () => clock, log: quiet });
    const ref = st.ref(ADM);
    st.lock({ ref, reason: 'departure', eraseAfter: clock + 14 * 864e5 });
    clock += 1000;
    const r = st.lock({ ref, reason: 'review', eraseAfter: clock + 3 * 864e5 });
    assert.equal(r.lock.reason, 'departure', 'the primary reason and deadline are kept (never restarted)');
    assert.equal(r.lock.review, true, 'the review lock is recorded');
    l.close(); l = openLedger({ dir, binding: path.join(root, 'binding.json'), initial: init, allowBootstrap: true });
    st = openPrivacyStore({ dir, ledger: l, now: () => clock, log: quiet });
    assert.equal(st.lockOf(ref).review, true, 'durable across a restart (schema validation accepts the flag)');
  } finally { l.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('r10 item 6 (admin-auth): every lock reason counts; live ban check for a departure-locked allowlisted admin, cached 60 s, fail closed', async () => {
  let clock = 1_800_000_000_000, calls = 0, answer = { ok: true, banned: false };
  const db = { users: { [ADM]: { id: ADM, name: 'n', inGuild: false, discordRoles: [], role: 'member' } } };
  let reasons = ['departure'];
  const discord = { loginEnabled: true, botEnabled: true, cfg: { guildId: '111111111111111111' }, guildBan: async () => { calls++; if (answer === 'throw') throw new Error('down'); return answer; } };
  const admin = createAdminAuth({ env: { DISCORD_ADMIN_USER_IDS: ADM }, discord, now: () => clock,
    access: { decide: () => ({ role: 'applicant', kicked: false }) }, getDb: () => db,
    privacy: { accessState: () => 'locked', lockReason: () => reasons[0], lockReasons: () => reasons, isRestoreRestricted: () => false } });
  const s = { key: ADM, discord: true };
  assert.equal((await admin.check(s)).admin, true, 'departure only, not banned: admin (O7)');
  assert.equal(calls, 1, 'one live ban lookup');
  assert.equal((await admin.check(s)).admin, true); assert.equal(calls, 1, 'cached within 60 s');
  clock += 61e3; answer = { ok: true, banned: true };
  assert.deepEqual(await admin.check(s), { admin: false, via: null, reason: 'banned' }, 'a Discord ban refuses');
  assert.equal(calls, 2, 'checked again after the 60 s interval');
  clock += 61e3; answer = { ok: false, error: 'timeout' };
  assert.deepEqual(await admin.check(s), { admin: false, via: null, reason: 'ban-unverifiable' }, 'undeterminable ban status refuses');
  answer = 'throw';
  assert.equal((await admin.check(s)).admin, false, 'a failing lookup refuses');
  discord.botEnabled = false; answer = { ok: true, banned: false };
  assert.equal((await admin.check(s)).admin, false, 'no bot: ban status cannot be determined -> refused');
  discord.botEnabled = true; clock += 61e3;
  reasons = ['departure', 'review'];
  assert.equal((await admin.check(s)).admin, false, 'a review lock recorded on top of the departure lock refuses');
  reasons = ['departure', 'kick'];
  assert.equal((await admin.check(s)).admin, false, 'a kick flag refuses');
  reasons = ['departure'];
  assert.equal((await admin.check(s)).admin, true, 'departure only again');
  // without the reasons API the departure exception is not granted (fail closed)
  const legacy = createAdminAuth({ env: { DISCORD_ADMIN_USER_IDS: ADM }, discord, now: () => clock, access: { decide: () => ({ role: 'applicant' }) }, getDb: () => db,
    privacy: { accessState: () => 'locked', lockReason: () => 'departure', isRestoreRestricted: () => false } });
  assert.equal((await legacy.check(s)).admin, false);
});
