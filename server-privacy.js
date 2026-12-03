'use strict';
// Data-subject routes and safe mode for the privacy lifecycle (A1, ARCHITECTURE-FREEZE 4.2).
//
// Routes (refused for support sessions, audited without personal detail):
//   GET  /api/admin/privacy                       officers: queue, states, policy, counts, safe-mode diagnostic
//   POST /api/admin/privacy/erase   {ownerKey}    ADMINISTRATORS: erase one person's personal data now (trigger 'request')
//   POST /api/admin/privacy/cancel  {opId}        ADMINISTRATORS: cancel a queued erasure that has not started
//   GET  /api/admin/privacy/export?ownerKey=...   ADMINISTRATORS: access export of one person's data (JSON download)
// Remediation r8 item 1 (K2 "administrative permanent deletion", privacy recovery operations): erase, cancel and the
// per-person export are admin.needAdmin routes ({admin:true}); an officer who is not an administrator gets 403.
//
// Safe mode: while store.status().ok === false every personal-data surface answers 503 with a diagnostic, because the
// tombstones that keep erased identities from coming back through a restore cannot be trusted. See safeModeBlocks().

const EXPORT_PATH = '/api/admin/privacy/export';
const SNOWFLAKE = /^\d{15,25}$/;

// Paths that stay available in safe mode: no personal data, and what an officer needs to see the diagnostic.
const SAFE_MODE_ALLOWED = new Set(['GET /api/config', 'POST /api/logout', 'GET /api/admin/privacy', 'GET /api/admin/security-ledger', 'GET /api/admin/diagnostics']);
function safeModeBlocks(method, pathname) {
  if (pathname.startsWith('/api/')) return !SAFE_MODE_ALLOWED.has(`${method} ${pathname}`);
  if (pathname === '/auth/discord/callback' || pathname === '/discord/interactions') return true;
  return /^\/uploads\/(gearshot|gearthumb|gearfolder)-/.test(pathname);   // private gear media
}
function safeModeBody(sm) {
  return { error: 'Personal data is temporarily unavailable: the privacy state is in recovery. An administrator has to resolve it.', code: sm.code, safeMode: true };
}

function installPrivacyRoutes({ route, need, audit, getPrivacy, loginEnabled = () => true }) {
  const notSupport = (user) => need(!user.support, 403, 'A regular administrator must handle data-subject requests.');
  const lifecycle = () => { const p = getPrivacy(); need(p, 503, 'The privacy lifecycle is not available on this server.'); return p; };
  const validKey = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64 && (!loginEnabled() || SNOWFLAKE.test(v));

  route('GET', '/api/admin/privacy', ({ user }) => {
    notSupport(user);
    const p = getPrivacy();
    if (!p) return { available: false, safeMode: null, policy: null, queue: [], counts: {} };
    return { available: true, ...p.list() };
  }, { officer: true });

  route('POST', '/api/admin/privacy/erase', async ({ body, user }) => {
    notSupport(user);
    const p = lifecycle();
    const key = body && body.ownerKey;
    need(validKey(key), 400, 'Pick a valid account (Discord user ID).');
    need(key !== user.key, 400, 'Another administrator has to handle an erasure request about yourself.');
    const r = await p.requestErasure(key, { trigger: 'request', actor: { key: user.key } });
    audit(user, 'privacy.erasure.request', { type: 'privacy', id: r.opId, name: 'Privacy operation' }, `An administrator requested erasure of one person's personal data (operation ${r.opId}).`);
    return r;
  }, { admin: true });

  route('POST', '/api/admin/privacy/cancel', ({ body, user }) => {
    notSupport(user);
    const p = lifecycle();
    const opId = body && body.opId;
    need(typeof opId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(opId), 400, 'Pick a pending erasure.');
    const r = p.cancel(opId);
    audit(user, 'privacy.erasure.cancel', { type: 'privacy', id: opId, name: 'Privacy operation' }, `An administrator cancelled a queued erasure (operation ${opId}).`);
    return r;
  }, { admin: true });

  route('GET', EXPORT_PATH, ({ user, query }) => {
    notSupport(user);
    const p = lifecycle();
    const key = query && query.ownerKey;
    need(validKey(key), 400, 'Pick a valid account (Discord user ID).');
    const out = p.exportPerson(key);
    audit(user, 'privacy.access.export', { type: 'privacy', id: '', name: 'Personal data export' }, 'An administrator exported one person\'s personal data (data-subject access request).');
    return out;
  }, { admin: true });
}

module.exports = { installPrivacyRoutes, safeModeBlocks, safeModeBody, EXPORT_PATH };
