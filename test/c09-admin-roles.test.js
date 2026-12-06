'use strict';
// C09: integrated Administration V4.1 + SupportAI UI - role matrix. For every role the REAL server state (/api/config,
// /api/state of a real GuildHub process, fake Discord) is rendered by the REAL integrated frontend (app.js, features.js,
// diagnostics.js, privacy panels, administration-ui.js) in a vm, and what the menu / Administration categories offer is
// compared with what the server actually allows on the matching routes. Presentation is not an authorization boundary:
// the server checks are asserted on their own, and every offered control must be allowed by the server.
// Roles: administrator+officer, officer, member, administrator who is not an officer (R9 K2/P1/P4), SupportAI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const BOTH = '794000000000000001', OFF = '794000000000000002', MEM = '794000000000000003', ADM = '794000000000000004';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString() });
const seed = () => ({
  nextId: 600,
  users: { [BOTH]: user(BOTH, 'Bothy'), [OFF]: user(OFF, 'Offy'), [MEM]: user(MEM, 'Memy'), [ADM]: user(ADM, 'Admy') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', role: 'DPS', active: true, builds: [], rank: 'Member', primaryWeapon: 'Staff', secondaryWeapon: 'Crossbow' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, coachUserIds: [] },
});

const FILES = ['app.js', 'features.js', 'geargear.js', 'shotcaller.js', 'alliance-management.js', 'diagnostics.js', 'tickets.js', 'privacy-reconcile.js', 'privacy-admin.js', 'tickets-review.js', 'administration-ui.js'];   // index.html order
function render(cfg, state) {
  const node = (k) => ({ id: k, innerHTML: '', textContent: '', className: '', style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, getClientRects: () => [{}], querySelectorAll: () => [], querySelector: () => null, appendChild() {}, append() {}, prepend() {}, remove() {}, closest: () => null, parentNode: { insertBefore() {} } });
  const storage = new Map();
  const c = { console, window: { innerWidth: 1440, matchMedia: () => ({ matches: false }), addEventListener() {}, requestAnimationFrame: (fn) => fn() },
    document: { activeElement: null, documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } }, body: node('body'), title: '', querySelector: (k) => (/youtube|ytimg/.test(k) ? null : node(k)), querySelectorAll: () => [], addEventListener() {}, getElementById: () => null, createElement: () => node('el') },
    localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, URLSearchParams, location: { search: '', hash: '#/admin' },
    fetch: () => new Promise(() => {}) };
  vm.createContext(c);
  for (const f of FILES) vm.runInContext(fs.readFileSync(path.join(__dirname, '../public', f), 'utf8'), c);
  c.__cfg = cfg; c.__state = state;
  vm.runInContext('S.cfg = __cfg; Object.assign(S, __state); render = () => {}; refresh = async () => {};', c);
  const run = (s) => vm.runInContext(s, c);
  // What the user can reach: render() only ever shows VIEWS[page] for a page canSee() allows (else the fallback page).
  const admin = run("canSee('admin')") ? run('VIEWS.admin()') : '';
  const nav = (/<nav class="iau-nav"[\s\S]*?<\/nav>/.exec(admin) || [''])[0];
  return {
    run, admin,
    page: run('route().page'),
    menu: [...run('navEligible().map((n) => n.key)')],
    categories: [...nav.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]),
    tiles: [...admin.matchAll(/class="iau-tile" data-act="iau-tile" data-key="([^"]+)" data-tile="([^"]+)"/g)].map((m) => m[1] + '/' + m[2]),
  };
}

test('C09 role matrix: menu and Administration categories match server enforcement (admin, officer, member, non-officer admin, SupportAI)', { timeout: 180000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'c9'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: `${BOTH},${ADM}`, DISCORD_OFFICER_USER_IDS: `${BOTH},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { both: await g.login(BOTH), off: await g.login(OFF), mem: await g.login(MEM), adm: await g.login(ADM) };
    const gen = await g.api('POST', '/api/admin/support-access/generate', { cookie: C.both, body: {} });
    assert.equal(gen.status, 200, gen.text);
    const sl = await fetch(g.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: g.base }, body: JSON.stringify({ username: 'SupportAI', code: gen.json.code }) });
    assert.equal(sl.status, 200);
    C.support = sl.headers.getSetCookie().find((x) => x.startsWith('gh_session=')).split(';')[0];
    const status = (who, m, p, body) => g.api(m, p, { cookie: C[who], body }).then((r) => r.status);
    const cfgFor = async (who) => (await g.api('GET', '/api/config', { cookie: C[who] })).json;

    const R = {};
    for (const who of Object.keys(C)) {
      const st = await g.api('GET', '/api/state?compact=1', { cookie: C[who] });
      assert.equal(st.status, 200, `${who} state`);
      const ui = render(await cfgFor(who), st.json);
      const srv = {
        export: await status(who, 'GET', '/api/export'),                                  // Maintenance > Backup (P4)
        officers: await status(who, 'PUT', '/api/admin/officers', { roleIds: [], userIds: [] }),   // Access > Officers form (P1)
        retention: await status(who, 'GET', '/api/admin/retention'),                      // Data Protection > Retention
        maintenance: await status(who, 'GET', '/api/admin/maintenance'),                  // Maintenance > Safe Mode
        settings: await status(who, 'PUT', '/api/settings', {}),                          // officer configuration (P6)
        diagnostics: await status(who, 'GET', '/api/admin/diagnostics'),
        shotcaller: await status(who, 'GET', '/api/shotcaller/status'),
      };
      R[who] = { ui, srv, user: st.json.user };
    }

    // Preconditions (server identity).
    assert.equal(R.both.user.role, 'officer'); assert.equal(R.both.user.isAdmin, true);
    assert.equal(R.off.user.role, 'officer'); assert.equal(R.off.user.isAdmin, false);
    assert.equal(R.mem.user.role, 'member'); assert.equal(R.mem.user.isAdmin, false);
    assert.equal(R.adm.user.role, 'member'); assert.equal(R.adm.user.isAdmin, true);
    assert.equal(R.support.user.support, true); assert.equal(R.support.user.readOnly, true);

    // Server enforcement on its own (authoritative).
    const expectSrv = {
      both: { export: 200, officers: 200, retention: 200, maintenance: 200, settings: 200, diagnostics: 200 },
      off: { export: 403, officers: 403, retention: 403, maintenance: 403, settings: 200, diagnostics: 200 },
      mem: { export: 403, officers: 403, retention: 403, maintenance: 403, settings: 403, diagnostics: 403 },
      adm: { export: 200, officers: 200, retention: 200, maintenance: 200, settings: 403, diagnostics: 403 },
      support: { export: 403, officers: 403, retention: 403, maintenance: 403, settings: 403 },
    };
    for (const [who, exp] of Object.entries(expectSrv)) for (const [k, v] of Object.entries(exp)) assert.equal(R[who].srv[k], v, `server ${who} ${k}`);
    assert.ok([200, 409].includes(R.support.srv.diagnostics), 'SupportAI diagnostics: technical view (200) or blocked (409)');
    assert.notEqual(R.support.srv.shotcaller, 200, 'SupportAI gets nothing from Shotcaller');

    // Presentation per role.
    const all = ['overview', 'guild', 'access', 'operations', 'connectivity', 'protection', 'maintenance'];
    assert.deepEqual(R.both.ui.categories, all);
    assert.deepEqual(R.off.ui.categories, all);
    assert.deepEqual(R.mem.ui.categories, []); assert.equal(R.mem.ui.run('VIEWS.admin()'), '<div class="empty">Officers only.</div>');
    assert.deepEqual(R.adm.ui.categories, ['overview', 'access', 'protection', 'maintenance']);
    assert.deepEqual(R.adm.ui.tiles.filter((t) => t.startsWith('access/')), ['access/officer']);
    assert.deepEqual(R.support.ui.categories, [], 'SupportAI cannot reach Administration (canSee + route -> diagnostics)');

    // Menu.
    for (const who of ['both', 'off', 'adm']) assert.ok(R[who].ui.menu.includes('admin'), `${who}: Admin in menu`);
    assert.ok(!R.mem.ui.menu.includes('admin'));
    assert.deepEqual(R.support.ui.menu, ['diagnostics'], 'SupportAI: technical diagnostics only');
    assert.equal(R.support.ui.page, 'diagnostics');
    for (const p of ['admin', 'events', 'shotcaller', 'profile', 'member', 'dashboard', 'points']) assert.equal(R.support.ui.run(`canSee('${p}')`), false, `SupportAI ${p}`);
    assert.ok(R.both.ui.menu.includes('diagnostics') && R.off.ui.menu.includes('diagnostics') && !R.mem.ui.menu.includes('diagnostics') && !R.adm.ui.menu.includes('diagnostics'));
    assert.ok(R.both.ui.menu.includes('shotcaller') && R.off.ui.menu.includes('shotcaller') && !R.adm.ui.menu.includes('shotcaller'));

    // Every offered control is allowed by the server (no control the server refuses), and vice versa for admin-only panels.
    for (const who of Object.keys(R)) {
      const { ui, srv } = R[who];
      const offersExport = /data-act="iau-export"/.test(ui.admin), offersOfficers = /data-form="officers"/.test(ui.admin);
      // The delivered design shows the Data Protection / Maintenance tiles to every officer; for an officer without admin the
      // tile holds no control ("No verified settings interface"), so the offered control is the privacy panel itself.
      const offersRetention = /<h3>Data Retention Settings<\/h3>/.test(ui.admin), offersSafe = /<h3>Privacy Safe Mode<\/h3>/.test(ui.admin);
      const offersConfig = ui.categories.includes('operations');
      assert.equal(offersExport, srv.export === 200, `${who}: Backup export offered <=> server allows`);
      assert.equal(offersOfficers, srv.officers === 200, `${who}: Officers form offered <=> server allows`);
      assert.equal(offersRetention, srv.retention === 200, `${who}: Retention tile <=> server allows`);
      assert.equal(offersSafe, srv.maintenance === 200, `${who}: Safe Mode tile <=> server allows`);
      assert.equal(offersConfig, srv.settings === 200, `${who}: officer configuration <=> server allows`);
      assert.equal(ui.menu.includes('diagnostics'), srv.diagnostics === 200 || (who === 'support' && srv.diagnostics === 409), `${who}: Diagnostics in menu <=> server answers`);
    }
    // Officer without admin: no admin-only panels and no privacy panels (P1/P4).
    assert.ok(!/data-form="officers"/.test(R.off.ui.admin) && !/iau-export|data-act="export"/.test(R.off.ui.admin));
    assert.ok(!/<h3>Privacy Safe Mode<\/h3>/.test(R.off.ui.admin));
    // Non-officer administrator: no officer configuration forms.
    for (const f of ['data-form="coaches"', 'data-form="quotes"', 'data-form="mercset"', 'data-form="iau-branding"', 'data-form="compliance"']) assert.ok(!R.adm.ui.admin.includes(f), `admin-only: ${f} hidden`);
    // Role provenance stays "unavailable" (no inference); backup history is session export metadata only.
    assert.match(R.both.ui.admin, /Discord\/environment grant provenance is not included/);
    assert.match(R.both.ui.admin, /Exports initiated in this browser session only\. A server-side backup inventory is not provided/);
    assert.match(R.both.ui.admin, /Officer: source unavailable/, 'env-granted officer is labelled "source unavailable"');
  } finally { await g.close(); }
});
