'use strict';
// Admin > Privacy & Recovery: Retention settings (UI concept 14) and Safe Mode / emergency override (UI concept 15).
// Every route is administrators only (route option `admin: true` => admin.needAdmin in server.js authorize(), live in
// Safe Mode); support, Alliance, passcode and non-admin officer sessions get 403. Nothing here returns personal data.
//
//   GET  /api/admin/retention                 { categories: retention.all(), policyManaged }
//   PUT  /api/admin/retention   { values: { category: days, ... } }   all-or-nothing; each change audited
//   GET  /api/admin/maintenance               maintenance.state() + admin configuration summary (no IDs)
//   POST /api/admin/maintenance/override      { reason, confirm: true }   INS-032 (first release only)
//   POST /api/admin/maintenance/override/end  {}                          INS-032

function installAdminPrivacyRoutes({ route, need, retention, maintenance, admin, privacyStatus = () => null }) {
  // Module errors carry { status, message }; rethrow them as the server's own HttpError (via need) so they are not logged.
  const http = (fn) => { try { return fn(); } catch (e) { if (e && e.status >= 400 && e.status < 500) need(false, e.status, e.message); throw e; } };
  route('GET', '/api/admin/retention', () => ({ categories: retention.all(), policyManaged: retention.policyManaged(),
    note: 'Deadlines are fixed when they start. A change applies to new deadlines only and never restores erased data.' }), { admin: true });

  route('PUT', '/api/admin/retention', ({ body, user }) => {
    const values = body && body.values;
    need(values && typeof values === 'object' && !Array.isArray(values) && Object.keys(values).length > 0, 400, 'Send the retention values to change.');
    const parsed = {};
    for (const [category, days] of Object.entries(values)) parsed[category] = http(() => retention.check(category, days));   // validate all first: all or nothing
    const changes = {};
    for (const [category, days] of Object.entries(parsed)) { const r = retention.set(category, days, { actorKey: user.key }); if (r.changed) changes[category] = { old: r.old, new: r.new }; }
    return { categories: retention.all(), changes };
  }, { admin: true });

  route('GET', '/api/admin/maintenance', () => {
    const st = maintenance.state();
    let detail = null; try { const sm = privacyStatus(); detail = sm ? { code: sm.code, message: sm.message || '' } : null; } catch { detail = null; }
    return { ...st, diagnostic: detail, admins: admin.publicConfig(), kinds: [...maintenance.KINDS], voice: 'independent' };
  }, { admin: true });

  // INS-032: emergency override entry point (first release only). Live admin verification happens in authorize().
  route('POST', '/api/admin/maintenance/override', ({ body, user }) => {
    return http(() => maintenance.activateOverride({ adminKey: user.key, reason: body && body.reason, confirm: body && body.confirm === true }));
  }, { admin: true });
  // INS-032
  route('POST', '/api/admin/maintenance/override/end', ({ user }) => maintenance.deactivateOverride({ adminKey: user.key }), { admin: true });
}

module.exports = { installAdminPrivacyRoutes };
