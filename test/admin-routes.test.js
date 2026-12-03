'use strict';
// S1 / K2 Option C end to end (real server.js, fake Discord): every administrator route against every identity class,
// the retention routes (D18/K3), and administrator identity in Safe Mode (role path live, allowlist independent).
// Non-admin sessions get 403; sessions that are not valid at all (forged, support without a grant, locked) get 401.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111', ALLIANCE = '222222222222222222';
const ID = { allow: '740000000000000001', role: '740000000000000002', envOff: '740000000000000003', roleOff: '740000000000000004', mem: '740000000000000005',
  appl: '740000000000000006', kick: '740000000000000007', removed: '740000000000000008', ally: '740000000000000009', allowAndRole: '740000000000000010' };
const ADMIN_ROLE = '840000000000000001', OFFICER_ROLE = '840000000000000002';
const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z', ...extra });
const seed = () => ({ nextId: 100, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} },
  users: Object.fromEntries(Object.entries(ID).map(([k, id]) => [id, user(id, 'N' + k, k === 'appl' ? { role: 'applicant', applicant: true, accepted: false, inGuild: false } : {})])) });
const ROUTES = [['GET', '/api/admin/retention'], ['PUT', '/api/admin/retention', { values: { memberData: 10 } }], ['GET', '/api/admin/maintenance'],
  ['POST', '/api/admin/maintenance/override', { reason: 'Trying to override as non-admin', confirm: true }], ['POST', '/api/admin/maintenance/override/end', {}],
  ['GET', '/api/admin/bans'], ['GET', '/api/admin/privacy/reconcile']];
const env = { DISCORD_ADMIN_USER_IDS: `${ID.allow},bad-id,${ID.allowAndRole}`, DISCORD_ADMIN_ROLE_ID: `${ADMIN_ROLE}`, DISCORD_OFFICER_USER_IDS: ID.envOff, DISCORD_OFFICER_ROLE_IDS: OFFICER_ROLE,
  MEMBERSHIP_FIRST_DELAY_MS: '600000', ROLE_REFRESH_INTERVAL_MS: '250', DISCORD_ADMIN_CHECK_TIMEOUT_MS: '300' };

test('admin route matrix: only verified administrators; officers, members, applicants, kicked, Alliance, support, forged -> refused', { timeout: 150000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'ar'.repeat(32), guild: GUILD, alliance: ALLIANCE, env });
  try {
    const C = {
      allow: await g.login(ID.allow), role: await g.login(ID.role, [ADMIN_ROLE]), envOff: await g.login(ID.envOff), roleOff: await g.login(ID.roleOff, [OFFICER_ROLE]),
      mem: await g.login(ID.mem), appl: await g.login(ID.appl, [], { inGuild: false }), kick: await g.login(ID.kick), removed: await g.login(ID.removed, [ADMIN_ROLE]),
    };
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.envOff, body: { basis: 'other', reviewed: true, ownerKey: ID.kick, reason: 'test' } })).status, 200);
    C.ally = await g.login(ID.ally, [], { alliance: true }).catch(() => g.mint({ key: ID.ally, name: 'Ally', role: 'alliance', allianceGuildId: ALLIANCE, discord: true, sid: 'a', iat: Date.now() + 1, exp: Date.now() + 3600e3 }));
    C.support = g.mint({ key: 'support', name: 'SupportAI', role: 'officer', support: true, supportGrant: 'g1', readOnly: true, sid: 's', iat: Date.now() + 1, exp: Date.now() + 3600e3 });
    C.forged = 'gh_session=' + Buffer.from(JSON.stringify({ key: ID.allow, discord: true, exp: Date.now() + 3600e3 })).toString('base64url') + '.' + 'A'.repeat(43);
    // role removed in Discord: the next role refresh (fresh sign-in => refreshed account) takes the role away
    g.setMember(GUILD, ID.removed, []);
    const gone = await poll(async () => { const r = await g.api('GET', '/api/admin/retention', { cookie: C.removed }); return { ok: r.status === 403, r }; }, { timeoutMs: 10000, everyMs: 100 });
    assert.equal(gone.r.status, 403, 'role removed -> not admin any more');
    const refused = { envOff: 403, roleOff: 403, mem: 403, appl: 403, removed: 403, ally: 403, kick: [401, 403], support: [401, 403], forged: 401, anon: 401 };
    for (const [method, p, body] of ROUTES) {
      for (const [who, want] of Object.entries(refused)) {
        const r = await g.api(method, p, { cookie: C[who], body });
        assert.ok([].concat(want).includes(r.status), `${who} ${method} ${p}: ${r.status} ${r.text.slice(0, 80)}`);
      }
      for (const who of ['allow', 'role']) {
        const r = await g.api(method, p, { cookie: C[who], body });
        assert.ok(![401, 403].includes(r.status), `${who} ${method} ${p}: ${r.status} ${r.text}`);
      }
    }
    // /api/state: isAdmin is visibility only
    const flags = {};
    for (const who of ['allow', 'role', 'envOff', 'roleOff', 'mem']) flags[who] = (await g.api('GET', '/api/state', { cookie: C[who] })).json.user.isAdmin;
    assert.deepEqual(flags, { allow: true, role: true, envOff: false, roleOff: false, mem: false });
    const stAdmin = (await g.api('GET', '/api/state', { cookie: C.allow })).json, stOff = (await g.api('GET', '/api/state', { cookie: C.envOff })).json;
    assert.equal(stAdmin.maintenance.safeMode, false);
    assert.equal(stOff.maintenance, undefined, 'maintenance state only for administrators');
    // the admin config never leaks IDs to clients
    const m = await g.api('GET', '/api/admin/maintenance', { cookie: C.allow });
    assert.deepEqual(m.json.admins, { roleConfigured: true, allowlistConfigured: true, allowlistCount: 2, invalidEntries: 1 });
    assert.ok(!m.text.includes(ID.allow) && !m.text.includes(ADMIN_ROLE));

    // ---- retention routes: bounds server-side, all-or-nothing, audited without personal data
    const put = (values, cookie = C.allow) => g.api('PUT', '/api/admin/retention', { cookie, body: { values } });
    assert.equal((await put({ memberData: 31 })).status, 400);
    assert.equal((await put({ memberData: 0 })).status, 400);
    assert.equal((await put({ appBackups: 6 })).status, 400);
    assert.equal((await put({ auditLogs: 181 })).status, 400);
    assert.equal((await put({ tombstones: 10 })).status, 400, 'policy-managed');
    assert.equal((await put({ memberData: 7, auditLogs: 20 })).status, 400);
    let cur = (await g.api('GET', '/api/admin/retention', { cookie: C.allow })).json;
    assert.equal(cur.categories.memberData.days, 10, 'the 400 above changed nothing (all or nothing); 10 came from the route matrix');
    const ok = await put({ memberData: 7, auditLogs: 120, appBackups: '45' });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.json.changes, { memberData: { old: 10, new: 7 }, auditLogs: { old: 90, new: 120 }, appBackups: { old: 30, new: 45 } });
    cur = (await g.api('GET', '/api/admin/retention', { cookie: C.role })).json;
    assert.deepEqual(Object.fromEntries(Object.entries(cur.categories).map(([k, v]) => [k, v.days])), { memberData: 7, officerAttribution: 14, unreviewedAttachments: 14, appBackups: 45, auditLogs: 120 });
    assert.deepEqual(Object.keys(cur.policyManaged).sort(), ['activeBans', 'technicalTickets', 'tombstones']);
    await poll(async () => ({ ok: JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8')).auditLog.filter((e) => e.action === 'privacy.retention.change').length >= 4 }));
    const entries = JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8')).auditLog.filter((e) => e.action === 'privacy.retention.change');
    for (const e of entries) {
      assert.equal(e.byName, 'Administrator');
      assert.ok([ID.allow, ID.role].includes(e.byKey));
      assert.ok(!/Nallow|Nrole|u0[0-9]/.test(JSON.stringify(e)), 'no names in the audit entry');
    }
  } finally { await g.close(); }
});

test('Safe Mode: administrator identity independent of the privacy store; role path live (removed/outage -> refused), allowlist always', { timeout: 150000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'as'.repeat(32), guild: GUILD, env: { ...env, ROLE_REFRESH_INTERVAL_MS: '600000', DISCORD_ADMIN_LIVE_CACHE_MS: '0' } });
  try {
    const C = { allow: await g.login(ID.allow), envOff: await g.login(ID.envOff) };
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.envOff, body: { basis: 'other', reviewed: true, ownerKey: ID.kick, reason: 'test' } })).status, 200);
    await poll(async () => ({ ok: fs.existsSync(path.join(g.dir, 'security-ledger', 'privacy-state.json')) }));
    await g.stop();
    fs.rmSync(path.join(g.dir, 'security-ledger', 'privacy-pepper.json'));            // pepper gone: restricted recovery
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(pepper-missing\)/);
    // role admin signs in during Safe Mode: verified by the live OAuth roles
    C.role = await g.login(ID.role, [ADMIN_ROLE]);
    const s = await g.api('GET', '/api/state', { cookie: C.role });
    assert.equal(s.status, 200, s.text);
    assert.equal(s.json.user.isAdmin, true);
    assert.equal((await g.api('GET', '/api/admin/maintenance', { cookie: C.role })).json.restrictedRecovery, true);
    // an officer without the admin role cannot sign in, and an existing officer session gets the diagnostic
    assert.equal(await g.login(ID.roleOff, [OFFICER_ROLE], { expectCookie: false }), null);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.envOff })).status, 503);
    // Discord times out: the role path fails closed (live check), the allowlist keeps working
    g.fake.state.memberFail = { mode: 'hang' };
    assert.equal((await g.api('GET', '/api/state', { cookie: C.role })).status, 503, 'role admin unverifiable during an outage');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.allow })).status, 200, 'allowlist independent of Discord and the privacy store');
    assert.ok(await g.login(ID.allow), 'allowlisted admin can sign in during Safe Mode');
    g.fake.state.memberFail = null;
    assert.equal((await g.api('GET', '/api/state', { cookie: C.role })).status, 200, 'verified again once Discord answers');
    // role removed in Discord: refused at the next (live) request
    g.setMember(GUILD, ID.role, []);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.role })).status, 503, 'role removed -> no admin access');
    assert.equal((await g.api('GET', '/api/admin/maintenance', { cookie: C.role })).status, 503);
  } finally { await g.close(); }
});
