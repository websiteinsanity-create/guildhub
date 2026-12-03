'use strict';
// Ban Ledger, read-only (lifecycle v2: Decisions 11/13, K1; ARCHITECTURE-FREEZE-R 3.4).
//
// Discord is the ONLY ban-management interface. GuildHub has no ban/unban routes and no ban buttons any more: ban
// state is synchronized from Discord by membership-reconcile.js (GET /guilds/{g}/bans, fallback per user) and applied
// through the privacy lifecycle (lock + session revocation intent in one store commit). This module keeps:
//   - isBanned(accountKey): enforcement helper (OAuth callback, application acceptance, RSVP buttons). Throws 503 while
//     the privacy store is in a recovery state, so callers fail closed.
//   - GET /api/admin/bans: administrators only (admin.needAdmin, ARCHITECTURE-FREEZE-R 3.1), never a support session.
//     Lists refs and dates only (no reason text exists any more) plus the last synchronization status.
//
//   const bans = require('./server-bans')({ route, need, store, needAdmin, syncStatus, now })
const { validSecurityKey } = require('./security-ledger');

const DISCORD_ID = /^\d{15,25}$/;

function createBanCheck(store) {
  return function isBanned(accountKey) {
    if (!validSecurityKey(accountKey)) return false;
    return !!store.ban(store.ref(accountKey));         // throws 503 in recovery state (fail closed)
  };
}

module.exports = function install(ctx) {
  const { route, need, store } = ctx;
  if (!store) throw TypeError('server-bans needs the privacy store');
  const isBanned = createBanCheck(store);
  const now = ctx.now || Date.now;
  const available = () => { const s = store.status(); need(s.ok, 503, 'Privacy state is unavailable. Contact an administrator.'); };
  const adminOnly = async (user) => {
    need(user && !user.support && !user.readOnly, 403, 'Administrator only.');
    need(typeof ctx.needAdmin === 'function', 403, 'Administrator only.');     // no admin authorization configured: closed
    await ctx.needAdmin(user);
  };

  route('GET', '/api/admin/bans', async ({ user, query }) => {
    await adminOnly(user); available();
    const at = now();
    let list = store.listBans();
    if (query && query.ownerKey !== undefined) {
      const key = String(query.ownerKey);
      need(DISCORD_ID.test(key), 400, 'Pick a valid Discord player ID.');
      const ref = store.ref(key);
      list = list.filter((b) => b.ref === ref);
    }
    let sync = null; try { sync = typeof ctx.syncStatus === 'function' ? ctx.syncStatus() : null; } catch { sync = null; }
    return {
      managedIn: 'discord',
      bans: list.sort((a, b) => a.createdAt - b.createdAt).map((b) => ({ ref: b.ref, source: b.source, createdAt: b.createdAt, reviewAfter: b.reviewAfter, reviewDue: b.reviewAfter <= at, ...(b.reviewedAt ? { reviewedAt: b.reviewedAt } : {}) })),
      sync,
    };
  }, { applicant: true });   // admin authorization is decided by needAdmin alone (independent of officer/member state, K2)

  return { isBanned };
};
module.exports.createBanCheck = createBanCheck;
