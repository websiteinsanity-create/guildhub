'use strict';
// Membership and ban reconciliation (Decisions 11-13, D12; ARCHITECTURE-FREEZE-R 3.4; K1).
//
//   const mr = createMembershipReconcile({ discord, getDb, save, privacy, decide, isOfficerKey, hasAlternativeAccess,
//                                          maintenance, hooks, now, log, guildId })
//   await mr.collect()  -> evidence  (Discord reads only; nothing changes)
//   mr.apply(evidence)  -> report    (lifecycle effects for every registered Discord-linked account)
//   await mr.runPass()  -> report    (collect + apply; one at a time)
//   mr.tick()                        (runs a pass when the last COMPLETE pass is older than intervalMs, default 12 h,
//                                     never more than 24 h; Decision 12 "at least every 24 hours")
//
// Rules:
//  - Members: paginated GET /guilds/{g}/members?limit=1000&after=.. (Server Members intent). Only a COMPLETE pass can
//    conclude "not a member". Errors, timeouts, 429 beyond the bounded wait and partial passes conclude nothing.
//    Without list access (401/403) a bounded per-user fallback (GET /guilds/{g}/members/{u}) is used; there only an
//    explicit 404/10007 for that user concludes "not a member".
//  - Bans: paginated GET /guilds/{g}/bans (Ban Members, K1), fallback per-user GET /guilds/{g}/bans/{u}. Discord's ban
//    reason text is never read. A ban locks (privacy.applyDiscordBan: one commit). A ban that a COMPLETE list no longer
//    contains, or a per-user 404/10026, is an unban (privacy.applyDiscordUnban).
//  - Alternative access (Alliance officers, coaches/guest coaches, env/Admin officers by id) is respected: such an
//    account is never locked for missing guild membership or member role.
//  - Applies to ALL registered Discord-linked accounts: the role-refresh 30-day sign-in window does not apply here.
//    Stored roles are updated from authoritative data, but role-refresh freshness (isFresh) is NOT touched.
//  - Emits hooks.authorizationChanged { key, wasOfficer, isOfficer, authoritative:true, at } on an authoritatively
//    observed officer loss/regain (never on errors). Rate limits: page delay, Retry-After honoured, back-off.
// Log lines carry counts and reason codes only.

const SNOWFLAKE = /^\d{15,25}$/;
const HOUR = 3600e3;
const rolesOf = (v) => (Array.isArray(v) ? v.map(String) : []);
const sameRoles = (a, b) => { const x = [...new Set(rolesOf(a))].sort(), y = [...new Set(rolesOf(b))].sort(); return x.length === y.length && x.every((v, i) => v === y[i]); };
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const realSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

function defaultAlternativeAccess(getDb, env = process.env) {
  const csv = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  return (key) => {
    const db = getDb(), st = (db && db.settings) || {};
    const list = (v) => (Array.isArray(v) ? v.map(String) : []);
    if (csv(env.DISCORD_OFFICER_USER_IDS).includes(key) || list(st.officerUserIds).includes(key)) return true;     // officers by id (Discord-independent)
    if (list(st.coachUserIds).includes(key)) return true;                                                           // coaches by id
    if ((db.guestCoaches || []).some((g) => g && g.discordId === key)) return true;                                // guest coaches (invitation)
    const aa = st.allianceAccess || {};
    if (list(aa.officerUserIds).includes(key)) return true;                                                         // Alliance officers
    return false;
  };
}

// Remediation r8 item 5: the single "may an authoritative 'not a member' lock this account (departure)?" rule, shared by
// this sweep and the role refresh (privacy-lifecycle observeMembership): only an ESTABLISHED account (accepted, stored
// inGuild:true, or owner of a non-mercenary character) without ALTERNATIVE ACCESS (Decision 12: env/Admin officers by id,
// coaches by id, guest coaches, Alliance officers) is locked.
const established = (db, key, rec) => !!rec && (rec.accepted === true || rec.inGuild === true || ((db && db.members) || []).some((m) => m && m.owner === key && !m.mercenary));
function departureLockable(db, key, rec, alt) {
  let hasAlt = true; try { hasAlt = typeof alt === 'function' && !!alt(key); } catch { hasAlt = true; }   // unverifiable alternative access: never lock
  return !hasAlt && established(db, key, rec);
}

function createMembershipReconcile({
  discord, getDb, save = () => {}, privacy, decide = null, isOfficerKey = null, hasAlternativeAccess = null, maintenance = null,
  hooks = {}, now = Date.now, log = console, guildId, intervalMs, pageLimit = 1000, pageDelayMs = 250, maxRetryWaitMs = 5000, maxRetries = 3,
  perUserBatch = 100, perUserDelayMs = 250, perUserTimeoutMs = 5000, sleep = realSleep,
} = {}) {
  if (!discord || typeof getDb !== 'function' || !privacy) throw new TypeError('createMembershipReconcile needs discord, getDb and privacy');
  const interval = Math.min(24 * HOUR, Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 12 * HOUR);
  const guild = () => String(guildId || (discord.cfg && discord.cfg.guildId) || '');
  const alt = typeof hasAlternativeAccess === 'function' ? hasAlternativeAccess : defaultAlternativeAccess(getDb);
  const say = (level, msg) => { try { (log[level] || log.log).call(log, '[membership] ' + msg); } catch { /* never break */ } };
  const allows = (kind) => { try { return !maintenance || typeof maintenance.allows !== 'function' || maintenance.allows(kind) === true; } catch { return false; } };
  const emit = (payload) => { for (const h of (hooks.authorizationChanged || [])) { try { const r = h(payload); if (r && r.catch) r.catch(() => {}); } catch { /* never breaks the pass */ } } };
  const officer = (key) => { try { return typeof isOfficerKey === 'function' && !!isOfficerKey(key); } catch { return false; } };
  const decideKey = (key) => { try { return typeof decide === 'function' ? decide(key) : null; } catch { return null; } };
  let running = null, blockedUntil = 0, lastCompleteAt = null, lastAttemptAt = null, last = null;
  const perUserChecked = new Map();   // key -> ms of the last authoritative per-user answer (fallback fairness)

  const registered = () => Object.keys(getDb().users || {}).filter((k) => SNOWFLAKE.test(k));

  // Paginate one list endpoint. 429: wait Retry-After when it is short (bounded), otherwise stop and back off.
  async function paginate(fetchPage) {
    const out = []; let after = '0', pages = 0, retries = 0;
    for (;;) {
      if (pages > 0 && pageDelayMs > 0) await sleep(pageDelayMs);
      let r;
      try { r = await fetchPage(after); } catch { r = { ok: false, kind: 'error' }; }
      if (!r || typeof r !== 'object') r = { ok: false, kind: 'error' };
      if (r.kind === 'rate_limited') {
        const waitMs = Math.max(1, Number(r.retryAfter) || 1) * 1000;
        if (waitMs <= maxRetryWaitMs && retries < maxRetries) { retries++; await sleep(waitMs); continue; }
        blockedUntil = Math.max(blockedUntil, now() + Math.min(waitMs, HOUR));
        return { complete: false, reason: 'rate_limited', items: out };
      }
      if (!r.ok) return { complete: false, reason: String(r.kind || 'error'), items: out };
      const items = r.members || r.ids || [];
      out.push(...items);
      pages++; retries = 0;
      if (r.last || !items.length) return { complete: true, items: out, pages };
      const lastId = (r.members ? items[items.length - 1].id : items[items.length - 1]);
      if (!SNOWFLAKE.test(String(lastId)) || BigInt(lastId) <= BigInt(after)) return { complete: false, reason: 'error', items: out };   // never loop
      after = String(lastId);
      if (pages > 10000) return { complete: false, reason: 'error', items: out };
    }
  }

  // Discord reads only. evidence = { members: {complete, roles: Map}|null, perUser: Map key->{member, roles}, bans:
  // {complete, ids: Set}|null, banPerUser: Map key->bool, errors: {...} }
  async function collect({ keys } = {}) {
    const g = guild();
    const ev = { at: now(), members: null, perUser: new Map(), bans: null, banPerUser: new Map(), errors: {}, guild: g };
    if (!discord.botEnabled || !SNOWFLAKE.test(g)) { ev.errors.config = 'no_bot'; return ev; }
    if (now() < blockedUntil) { ev.errors.rateLimited = true; return ev; }
    const targets = (keys || registered()).filter((k) => SNOWFLAKE.test(k));
    // members
    if (typeof discord.listGuildMembersPage === 'function') {
      const r = await paginate((after) => discord.listGuildMembersPage(g, { after, limit: pageLimit }));
      if (r.complete) ev.members = { complete: true, roles: new Map(r.items.map((m) => [m.id, m.roles])) };
      else { ev.errors.members = r.reason; if (r.reason === 'no_access' || r.reason === 'invalid') await perUserMembers(g, targets, ev); }
    } else await perUserMembers(g, targets, ev);
    if (now() < blockedUntil) return ev;
    // bans
    if (typeof discord.listGuildBansPage === 'function') {
      const r = await paginate((after) => discord.listGuildBansPage(g, { after, limit: pageLimit }));
      if (r.complete) ev.bans = { complete: true, ids: new Set(r.items.map(String)) };
      else { ev.errors.bans = r.reason; if (r.reason !== 'rate_limited') await perUserBans(g, targets, ev); }
    } else await perUserBans(g, targets, ev);
    return ev;
  }
  async function perUserMembers(g, targets, ev) {
    if (typeof discord.guildMember !== 'function') return;
    const order = [...targets].sort((a, b) => (perUserChecked.get(a) || 0) - (perUserChecked.get(b) || 0)).slice(0, perUserBatch);
    let first = true;
    for (const key of order) {
      if (!first && perUserDelayMs > 0) await sleep(perUserDelayMs);
      first = false;
      let r; try { r = await discord.guildMember(g, key, { timeoutMs: perUserTimeoutMs }); } catch { r = { ok: false, kind: 'error' }; }
      if (r && r.kind === 'rate_limited') { blockedUntil = Math.max(blockedUntil, now() + Math.min(Math.max(1, Number(r.retryAfter) || 1) * 1000, HOUR)); ev.errors.perUser = 'rate_limited'; return; }
      if (r && r.ok === true && Array.isArray(r.roles)) { ev.perUser.set(key, { member: true, roles: r.roles.map(String) }); perUserChecked.set(key, now()); }
      else if (r && r.kind === 'not_member') { ev.perUser.set(key, { member: false, roles: [] }); perUserChecked.set(key, now()); }
    }
  }
  async function perUserBans(g, targets, ev) {
    if (typeof discord.guildBan !== 'function') return;
    // only accounts GuildHub knows plus refs already banned in the store (so that an unban can be seen)
    const order = targets.slice(0, perUserBatch);
    let first = true;
    for (const key of order) {
      if (!first && perUserDelayMs > 0) await sleep(perUserDelayMs);
      first = false;
      let r; try { r = await discord.guildBan(g, key, { timeoutMs: perUserTimeoutMs }); } catch { r = { ok: false, kind: 'error' }; }
      if (r && r.kind === 'rate_limited') { blockedUntil = Math.max(blockedUntil, now() + Math.min(Math.max(1, Number(r.retryAfter) || 1) * 1000, HOUR)); ev.errors.banPerUser = 'rate_limited'; return; }
      if (r && r.ok === true) ev.banPerUser.set(key, !!r.banned);
    }
  }

  // Membership verdict for one key from the evidence: 'member' | 'not_member' | 'unknown'.
  function memberVerdict(ev, key) {
    if (ev.members && ev.members.complete) return ev.members.roles.has(key) ? 'member' : 'not_member';
    const p = ev.perUser.get(key);
    return p ? (p.member ? 'member' : 'not_member') : 'unknown';
  }
  function rolesFrom(ev, key) { return ev.members && ev.members.complete ? ev.members.roles.get(key) : (ev.perUser.get(key) || {}).roles; }
  // Ban verdict: 'banned' | 'not_banned' | 'unknown'.
  function banVerdict(ev, key) {
    if (ev.bans && ev.bans.complete) return ev.bans.ids.has(key) ? 'banned' : 'not_banned';
    return ev.banPerUser.has(key) ? (ev.banPerUser.get(key) ? 'banned' : 'not_banned') : 'unknown';
  }

  function apply(ev) {
    const report = { checked: 0, members: 0, notMembers: 0, locked: 0, readmitted: 0, banned: 0, unbanned: 0, rolesChanged: 0, authorizationChanged: 0, unknown: 0, skipped: false,
      complete: !!(ev.members && ev.members.complete), bansComplete: !!(ev.bans && ev.bans.complete), errors: { ...ev.errors } };
    if (!allows('personal-data-job')) { report.skipped = 'paused'; return report; }
    const db = getDb();
    let dirty = false;
    // ---- bans first (enforcement before anything else)
    if (ev.bans && ev.bans.complete) {
      const knownRefs = new Map();
      for (const k of registered()) { try { knownRefs.set(k, privacy.refOf ? privacy.refOf(k) : null); } catch { /* skip */ } }
      for (const key of ev.bans.ids) {
        if (!SNOWFLAKE.test(key)) continue;
        const knownAccount = own(db.users, key) || (db.members || []).some((m) => m && m.owner === key);
        let tomb = false; try { tomb = typeof privacy.hasTombstone === 'function' && privacy.hasTombstone(key); } catch { tomb = false; }
        if (!knownAccount && !tomb) continue;          // never-registered ids: not stored (data minimization)
        try { const r = privacy.applyDiscordBan(key); if (r && r.created) report.banned++; } catch (e) { report.errors.ban = e.code || 'error'; }
      }
      // complete list: every stored ban Discord no longer lists is an unban
      try {
        const listed = new Set(); for (const key of ev.bans.ids) { try { listed.add(privacy.refOf(key)); } catch { /* skip */ } }
        for (const ref of privacy.bannedRefs()) if (!listed.has(ref)) { try { if (privacy.applyDiscordUnban(null, { ref }).lifted) report.unbanned++; } catch (e) { report.errors.unban = e.code || 'error'; } }
      } catch (e) { report.errors.unban = e.code || 'error'; }
    } else {
      for (const [key, banned] of ev.banPerUser) {
        try {
          if (banned) { const r = privacy.applyDiscordBan(key); if (r && r.created) report.banned++; }
          else if (privacy.accessState(key) === 'banned' || privacy.isBannedRef(privacy.refOf(key))) { if (privacy.applyDiscordUnban(key).lifted) report.unbanned++; }
        } catch (e) { report.errors.ban = e.code || 'error'; }
      }
    }
    // ---- membership for every registered Discord-linked account
    for (const key of registered()) {
      const rec = db.users[key];
      if (!rec || typeof rec !== 'object') continue;
      const verdict = memberVerdict(ev, key);
      if (verdict === 'unknown') { report.unknown++; continue; }
      report.checked++;
      if (banVerdict(ev, key) === 'banned') continue;     // handled above; a banned person is never readmitted
      const st = privacy.accessState(key);
      if (st === 'erased' || st === 'unknown') continue;
      const wasOfficer = officer(key);
      const before = decideKey(key);
      if (verdict === 'member') {
        report.members++;
        const roles = rolesFrom(ev, key) || [];
        if (!sameRoles(rec.discordRoles, roles) || rec.inGuild !== true) { rec.discordRoles = roles.map(String); rec.inGuild = true; dirty = true; report.rolesChanged++; }
        const after = decideKey(key);
        const isOfficer = officer(key);
        if (wasOfficer !== isOfficer) { emit({ key, wasOfficer, isOfficer, authoritative: true, at: now() }); report.authorizationChanged++; }
        const member = !!after && !after.kicked && after.role !== 'applicant';
        if (st === 'locked') { try { if (privacy.liveObservation(key, { inGuild: true, member, source: 'membership' }).readmitted) report.readmitted++; } catch { /* retried next pass */ } continue; }
        try { privacy.liveObservation(key, { inGuild: true, member, source: 'membership' }); } catch { /* informational */ }
        // Decision 12: loss of role eligibility (member role removed, no accepted application, no alternative access)
        if (st === 'active' && before && !before.kicked && before.role !== 'applicant' && after && after.role === 'applicant' && !alt(key)) {
          try { privacy.lockAccount(key, { reason: 'departure' }); report.locked++; } catch (e) { report.errors.lock = e.code || 'error'; }
        }
        continue;
      }
      // verdict === 'not_member' (complete pass or an explicit per-user 10007)
      report.notMembers++;
      if (st !== 'active' || !departureLockable(db, key, rec, alt)) {
        if (rec.inGuild !== false && !alt(key) && st === 'active') { rec.inGuild = false; rec.discordRoles = []; dirty = true; }
        continue;
      }
      rec.inGuild = false; rec.discordRoles = []; dirty = true;
      try { privacy.lockAccount(key, { reason: 'departure' }); report.locked++; } catch (e) { report.errors.lock = e.code || 'error'; }
      if (wasOfficer && !officer(key)) report.authorizationChanged++;     // emitted by the lifecycle lock
    }
    if (dirty) { try { save(); } catch { report.errors.save = 'error'; } }
    return report;
  }

  async function runPass({ keys } = {}) {
    if (running) return running;
    running = (async () => {
      lastAttemptAt = now();
      if (!allows('personal-data-job')) { last = { skipped: 'paused', at: now() }; return last; }
      const ev = await collect({ keys });
      const report = apply(ev);
      report.at = now();
      if (report.complete || (!keys && ev.perUser.size && ev.perUser.size >= registered().length)) lastCompleteAt = now();
      last = report;
      const reasons = Object.entries(report.errors).map(([k, v]) => `${k}=${v}`).join(',') || 'none';
      say(report.errors && Object.keys(report.errors).length ? 'warn' : 'log', `pass complete=${report.complete} bans=${report.bansComplete} checked=${report.checked} locked=${report.locked} readmitted=${report.readmitted} banned=${report.banned} unbanned=${report.unbanned} unknown=${report.unknown} reasons=${reasons}`);
      return report;
    })().finally(() => { running = null; });
    return running;
  }
  const due = () => !lastCompleteAt || now() - lastCompleteAt >= interval;
  function tick() { if (running || !due() || now() < blockedUntil) return Promise.resolve(null); return runPass(); }
  let timer = null;
  function start({ everyMs = HOUR, firstDelayMs = 60e3 } = {}) {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, Math.max(1000, everyMs)); if (timer.unref) timer.unref();
    const f = setTimeout(() => { tick().catch(() => {}); }, Math.max(0, firstDelayMs)); if (f.unref) f.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  const stats = () => ({ lastCompleteAt, lastAttemptAt, blockedUntil: blockedUntil > now() ? blockedUntil : null, intervalMs: interval, running: !!running, last });
  return { collect, apply, runPass, tick, due, start, stop, stats, memberVerdict, banVerdict };
}

module.exports = { createMembershipReconcile, defaultAlternativeAccess, departureLockable };
