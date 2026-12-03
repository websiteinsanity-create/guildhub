'use strict';
// GuildHub administrator authorization (K2 Option C, ARCHITECTURE-FREEZE-R 3.1).
//
// "Administrator" (Decisions 14, 17, 19) is a tier of its own. It is NOT the officer tier:
//   - officers are never admins automatically (DISCORD_OFFICER_USER_IDS / officer roles grant nothing here);
//   - an admin is not an officer for unrelated permissions (access.js decides those, unchanged).
//
// An administrator is a verified, Discord-authenticated session of an account that either
//   (a) holds the configured Discord admin role (DISCORD_ADMIN_ROLE_ID, one snowflake or a comma-separated list),
//       verified fresh: role-refresh freshness, otherwise a bounded live lookup (roleRefresh.refreshOne). In Safe Mode
//       (`live: true`) the roles must have been read from Discord within the last 60 s (live check, 60 s cache).
//       Role removed => not admin. Discord unavailable => not admin by role (fail closed).
//   (b) is on the env-only emergency allowlist DISCORD_ADMIN_USER_IDS (never read from db.json or the privacy store,
//       so it keeps working while either is damaged; needs only the authenticated Discord session).
//
// Never admin: passcode/demo sessions, support sessions, Alliance sessions, kicked accounts, accounts the privacy
// lifecycle reports as locked/banned/erased (in-memory accessState; 'unknown' = store unreadable is not a refusal by
// itself, because neither path may depend on the privacy store), accounts on a readable ban list, malformed keys.
// Missing or malformed configuration means "no admins of that kind". Nothing defaults open.
//
//   const admin = createAdminAuth({ env, discord, roleRefresh, access, getDb, now, privacy, isBanned, HttpError })
//   admin.config()                        { roleIds:[...], allowlistCount, invalidEntries }   (server-side only)
//   admin.publicConfig()                  { roleConfigured, allowlistConfigured, allowlistCount }   (safe for clients)
//   await admin.check(user, { live })     { admin, via:'allowlist'|'role'|null, reason }
//   await admin.needAdmin(user, { live }) throws 403 'Administrator only.'
//   admin.loginCandidate(id, roles, inGuild)   live OAuth roles (Safe Mode sign-in of an admin)

const SNOWFLAKE = /^\d{15,25}$/;
const LIVE_CACHE_MS = 60e3;

function parseIds(raw) {
  const ids = [], invalid = [];
  for (const part of String(raw == null ? '' : raw).split(',')) {
    const v = part.trim();
    if (!v) continue;
    if (SNOWFLAKE.test(v)) { if (!ids.includes(v)) ids.push(v); } else invalid.push(v);
  }
  return { ids, invalid: invalid.length };
}

function createAdminAuth({ env = process.env, discord, roleRefresh = null, access, getDb, now = Date.now, privacy = null, isBanned = null,
  HttpError = null, liveTimeoutMs, liveCacheMs } = {}) {
  if (!discord || !access || typeof getDb !== 'function') throw new TypeError('createAdminAuth needs discord, access and getDb');
  const roles = parseIds(env.DISCORD_ADMIN_ROLE_ID);
  const allow = parseIds(env.DISCORD_ADMIN_USER_IDS);
  const t = Number(liveTimeoutMs ?? env.DISCORD_ADMIN_CHECK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(t) && t > 0 ? Math.min(t, 5000) : 1500;
  // Safe Mode live-check cache: at most 60 s (DISCORD_ADMIN_LIVE_CACHE_MS may only shorten it; 0 = every request live).
  const c = Number(liveCacheMs ?? env.DISCORD_ADMIN_LIVE_CACHE_MS);
  const cacheMs = Number.isFinite(c) && c >= 0 ? Math.min(c, LIVE_CACHE_MS) : LIVE_CACHE_MS;
  const rr = () => (typeof roleRefresh === 'function' ? roleRefresh() : roleRefresh);
  const priv = () => (typeof privacy === 'function' ? privacy() : privacy);
  const no = (reason) => ({ admin: false, via: null, reason });
  const forbidden = () => {
    if (typeof HttpError === 'function') return new HttpError(403, 'Administrator only.');
    return Object.assign(new Error('Administrator only.'), { status: 403 });
  };
  const recordOf = (key) => { const u = getDb().users || {}; return Object.prototype.hasOwnProperty.call(u, key) && u[key] && typeof u[key] === 'object' ? u[key] : null; };

  // r8 item 6: true only for an allowlisted key whose sole restriction is a pending backup reconciliation.
  const restoreRestrictedOnly = (key) => {
    if (!allow.ids.includes(key)) return false;
    const p = priv();
    try { return !!p && typeof p.isRestoreRestricted === 'function' && p.isRestoreRestricted(key) === true; } catch { return false; }
  };
  // r9 item 12 (owner clarification O7, 2026-11-27): an env-allowlisted administrator whose ONLY restriction is a Decision 12
  // DEPARTURE lock (left the Discord server) keeps admin authorization - the allowlist is independent of the db and the
  // privacy store (K2). The member data stays locked (14-day lifecycle unchanged, characters hidden, sessions issued before
  // the lock revoked); a kick, a ban (lock reason or ban list), an erasure or a review lock still refuse.
  // r10 item 6: ALL recorded lock reasons must be 'departure' (privacy.lockReasons: primary reason + sticky kick/review
  // flags) - a later review lock is no longer masked by an earlier departure lock. Without lockReasons: refuse.
  const departureLockedOnly = (key) => {
    if (!allow.ids.includes(key)) return false;
    const p = priv();
    try {
      if (!p || typeof p.lockReasons !== 'function') return false;
      const rs = p.lockReasons(key);
      return Array.isArray(rs) && rs.length === 1 && rs[0] === 'departure' && (typeof p.lockReason !== 'function' || p.lockReason(key) === 'departure');
    } catch { return false; }
  };
  // r10 item 6 (O7 "a Discord ban still refuses"): a departure-locked allowlisted admin has left the server, so neither the
  // member list nor role refresh can see a ban any more. Their ban status is checked LIVE (discord.guildBan) at most every
  // 60 s (the admin live-check interval); an unknown answer (no bot, error, timeout) refuses - fail closed.
  const banCache = new Map();
  async function liveBanRefusal(key) {
    const c = banCache.get(key);
    if (c && now() - c.at <= cacheMs && cacheMs > 0) return c.refusal;
    let r = null;
    try {
      if (!discord.botEnabled || typeof discord.guildBan !== 'function' || !discord.cfg || !SNOWFLAKE.test(String(discord.cfg.guildId || ''))) r = { ok: false };
      else {
        let timer;
        r = await Promise.race([Promise.resolve().then(() => discord.guildBan(discord.cfg.guildId, key, { timeoutMs })), new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false }), timeoutMs + 250); })]);
        clearTimeout(timer);
      }
    } catch { r = { ok: false }; }
    const refusal = !r || r.ok !== true ? 'ban-unverifiable' : r.banned ? 'banned' : null;
    if (refusal !== 'ban-unverifiable') banCache.set(key, { at: now(), refusal }); else banCache.delete(key);
    if (banCache.size > 1000) banCache.clear();
    return refusal;
  }
  // Identity and status gates shared by both paths. Returns a refusal reason or null.
  function baseRefusal(user) {
    if (!user || typeof user !== 'object') return 'no-session';
    if (!discord.loginEnabled) return 'not-discord-mode';                       // passcode/demo sessions never qualify
    if (user.support || user.supportGrant || user.readOnly) return 'support-session';
    if (user.role === 'alliance' || user.allianceGuildId) return 'alliance-session';
    if (user.discord !== true) return 'not-discord-session';
    const key = typeof user.key === 'string' ? user.key : '';
    if (!SNOWFLAKE.test(key)) return 'invalid-key';
    let d = null; try { d = access.decide(key); } catch { d = null; }
    if (!d) return 'no-account';
    if (user.kicked || d.kicked) return 'kicked';
    const p = priv();
    if (p && typeof p.accessState === 'function') {
      let st = 'unknown'; try { st = p.accessState(key); } catch { st = 'unknown'; }
      // r8 item 6 (Decision 14/Q5 "authenticated admin access stays available"): a reconciliation-pending restriction of
      // restored data (no lock, ban or erasure behind it) does not refuse an env-allowlisted key - otherwise nobody could
      // resolve the reconciliation. Real locks, bans and erasures still refuse; role admins still need verification.
      if (st === 'locked' && (restoreRestrictedOnly(key) || departureLockedOnly(key))) { /* allowlist: not a refusal (r8 item 6, r9 item 12 / O7) */ }
      else if (st === 'locked' || st === 'banned' || st === 'erased') return st;   // 'unknown' (store unreadable) decides nothing here
    }
    if (typeof isBanned === 'function') { try { if (isBanned(key)) return 'banned'; } catch { /* unreadable ban state: enforced where readable */ } }
    return null;
  }

  async function liveRoleCheck(r, key) {
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => r.refreshOne(key, { timeoutMs, cooldownMs: cacheMs })),
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs + 250); }),
      ]);
    } catch { /* fail closed below */ } finally { clearTimeout(timer); }
  }

  async function check(user, { live = false } = {}) {
    const refusal = baseRefusal(user);
    if (refusal) return no(refusal);
    const key = user.key;
    if (allow.ids.includes(key)) {
      if (departureLockedOnly(key)) {
        const banned = await liveBanRefusal(key);
        if (banned) return no(banned);
        const again = baseRefusal(user);                                                   // re-read after the await
        if (again) return no(again);
      }
      return { admin: true, via: 'allowlist', reason: 'allowlist' };
    }
    if (!roles.ids.length) return no('not-configured');
    const r = rr();
    if (!r || typeof r.freshness !== 'function' || typeof r.refreshOne !== 'function') return no('role-unverifiable');   // no bot: fail closed
    const rec0 = recordOf(key);
    const hasRole = (rec) => !!rec && rec.inGuild === true && Array.isArray(rec.discordRoles) && rec.discordRoles.map(String).some((x) => roles.ids.includes(x));
    // Stale roles that do not even contain the admin role are refused without a Discord call (fail closed; the next
    // refresh or sign-in picks up a newly granted role). r9 item 4: this now also applies in Safe Mode (`live`), so
    // the Safe Mode gate does not query Discord - and write roles / try departure locks - for every signed-in
    // non-admin request. Only a key whose cached roles CAN make it an administrator is verified live (60 s cache).
    // A Safe Mode sign-in of a newly granted role admin still works: the OAuth callback reads the roles live.
    if (!hasRole(rec0)) return no('role-missing');
    const freshEnough = () => {
      try {
        if (!live) return r.isFresh(key) === true;                                       // ROLE_MAX_STALE_MINUTES (role-refresh)
        const f = Number(r.freshness(key)) || 0;
        return f > 0 && now() - f <= cacheMs && cacheMs > 0;                             // Safe Mode: live, <= 60 s cache
      } catch { return false; }
    };
    if (!freshEnough()) {
      const t0 = now();
      await liveRoleCheck(r, key);
      let f = 0; try { f = Number(r.freshness(key)) || 0; } catch { f = 0; }
      if (!(f >= t0)) return no('role-unverified');                                      // no successful live answer: Discord unavailable / timeout
    }
    // Re-read after the await: the record, a kick or a lock may have changed meanwhile.
    const again = baseRefusal(user);
    if (again) return no(again);
    return hasRole(recordOf(key)) ? { admin: true, via: 'role', reason: 'role' } : no('role-missing');
  }

  async function needAdmin(user, opts = {}) {
    let r;
    try { r = await check(user, opts); } catch { r = no('error'); }
    if (!r.admin) throw forbidden();
    return r;
  }

  // Safe Mode OAuth sign-in: `roles`/`inGuild` come from the live Discord sign-in itself (an authoritative live check).
  function loginCandidate(id, liveRoles, inGuild) {
    const key = String(id || '');
    if (!SNOWFLAKE.test(key)) return null;
    if (allow.ids.includes(key)) return 'allowlist';
    if (roles.ids.length && inGuild === true && Array.isArray(liveRoles) && liveRoles.map(String).some((x) => roles.ids.includes(x))) return 'role';
    return null;
  }

  const config = () => ({ roleIds: [...roles.ids], allowlistCount: allow.ids.length, invalidEntries: roles.invalid + allow.invalid });
  const publicConfig = () => ({ roleConfigured: roles.ids.length > 0, allowlistConfigured: allow.ids.length > 0, allowlistCount: allow.ids.length, invalidEntries: roles.invalid + allow.invalid });

  // r8 item 6: the env allowlist (no db, no privacy store) - used by the session check and loginGate exemption only.
  const isAllowlisted = (key) => typeof key === 'string' && SNOWFLAKE.test(key) && allow.ids.includes(key);
  return { check, needAdmin, config, publicConfig, loginCandidate, isAllowlisted, restoreRestrictedOnly, departureLockedOnly, liveCacheMs: cacheMs };
}

module.exports = { createAdminAuth, parseIds };
