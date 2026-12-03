'use strict';
// Admin > Privacy & Recovery > Retention (concept 14) and Safe Mode (concept 15), public/privacy-admin.js, rendered in a vm
// with the real app.js + features.js + privacy-reconcile.js (same pattern as reconcile-ui.test.js). Visibility only: the
// server enforces admin.needAdmin (admin-routes.test.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

const RET = { categories: { memberData: { days: 14, min: 1, max: 30, default: 14 }, officerAttribution: { days: 14, min: 1, max: 30, default: 14 }, unreviewedAttachments: { days: 9, min: 1, max: 30, default: 14 }, appBackups: { days: 30, min: 7, max: 90, default: 30 }, auditLogs: { days: 90, min: 30, max: 180, default: 90 } },
  policyManaged: { activeBans: 'Until the ban is lifted in Discord.', tombstones: 'While needed.', technicalTickets: 'While relevant.' }, note: 'Deadlines are fixed when they start.' };
const MNT = (over = {}) => ({ safeMode: true, code: 'state-rollback', restrictedRecovery: false, override: null, overrideEffective: false, paused: ['backup'], scheduler: { ticks: 3, lastTickAt: null, skipped: {} }, diagnostic: { code: 'state-rollback', message: 'stale <state>' }, admins: {}, kinds: [], ...over });

function ui(responses, { admin = true } = {}) {
  const calls = [];
  const nodes = new Map();
  const node = (k) => { if (!nodes.has(k)) nodes.set(k, { id: k, innerHTML: '', textContent: '', className: '', open: false, scrollTop: 0, scrollHeight: 100, clientHeight: 100, style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, getClientRects: () => [{}], querySelectorAll: () => [], querySelector: () => null, showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, remove() { nodes.delete('banner'); }, appendChild() {}, append() {}, prepend() {}, closest: () => null, parentNode: { insertBefore: (el) => nodes.set('banner', el) } }); return nodes.get(k); };
  const storage = new Map();
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const key = Object.keys(responses).find((k) => url.startsWith(k));
    const body = key ? responses[key] : {};
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const c = { console, window: { innerWidth: 1440, matchMedia: () => ({ matches: false }), addEventListener() {}, requestAnimationFrame: (fn) => fn() }, document: { activeElement: null, documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } }, body: node('body'), title: '', querySelector: node, querySelectorAll: () => [], addEventListener() {},
    getElementById: (id) => (id === 'main' ? node('#main') : id === 'pa-banner' ? nodes.get('banner') || null : null), createElement: () => node('el' + Math.random()) },
  localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, URLSearchParams, location: { search: '', hash: '#/admin' }, fetch: fetchImpl };
  vm.createContext(c);
  for (const f of ['app.js', 'features.js', 'privacy-reconcile.js', 'privacy-admin.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../public', f), 'utf8'), c);
  vm.runInContext(`S.user = { role: "officer", key: "300000000000000003", isAdmin: ${admin} }; render = () => { globalThis.__renders = (globalThis.__renders || 0) + 1; }; refresh = async () => {};`, c);
  const run = (s) => vm.runInContext(s, c);
  const panels = () => run("ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2].map(fn=>fn()).join('\\n')");
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
  return { run, panels, settle, calls, node, nodes };
}

test('one Privacy & Recovery group; non-admins see nothing of these panels and nothing is fetched', async () => {
  const h = ui({}, { admin: false });
  assert.equal(h.run("ADMIN_CATEGORIES.filter(c=>c[0]==='privacy').length"), 1);
  assert.equal(h.run("ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2].length"), 3, 'reconcile + safe mode + retention panels in one group');
  h.run("ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2].slice(1).map(fn=>fn())");
  await h.settle();
  assert.equal(h.run("ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2].slice(1).map(fn=>fn()).join('')"), '');
  assert.ok(!h.calls.some((x) => /retention|maintenance/.test(x.url)));
});

test('retention panel (concept 14): five bounded categories, policy-managed rows, Restore Defaults / Save; saves only changes', async () => {
  const h = ui({ '/api/admin/retention': RET, '/api/admin/maintenance': MNT({ safeMode: false, code: null, paused: [] }) });
  h.panels(); await h.settle();
  const out = h.panels();
  for (const s of ['Data Retention Settings', 'Member Data', 'Former Officer Attribution', 'Unreviewed Ticket Attachments', 'Application Backups', 'Audit Logs', 'Minimum 7 / Maximum 90', 'Minimum 30 / Maximum 180', 'Ban records &amp; tombstones', 'Policy managed', 'Restore Defaults', 'Save Settings'])
    assert.ok(out.includes(s), 'missing ' + s);
  assert.ok(out.includes('name="auditLogs" min="30" max="180"'), 'client-side bounds mirror the server (server enforces)');
  assert.ok(out.includes('class="panel pa-row"') && out.includes('class="btn primary"'));
  h.run("ACTIONS['pa-defaults']()");
  assert.ok(h.panels().includes('name="unreviewedAttachments" min="1" max="30" step="1" value="14"'));
  await h.run(`FORMS['pa-retention'](null, { memberData: '14', officerAttribution: '14', unreviewedAttachments: '14', appBackups: '30', auditLogs: '120' })`);
  const put = h.calls.find((x) => x.method === 'PUT');
  assert.deepEqual(put.body, { values: { unreviewedAttachments: 14, auditLogs: 120 } });
});

test('Safe Mode panel (concept 15) and override dialog: warning, mandatory reason, typed confirmation (INS-032)', async () => {
  const h = ui({ '/api/admin/retention': RET, '/api/admin/maintenance': MNT() });
  h.panels(); await h.settle();
  const out = h.panels();
  for (const s of ['Privacy Safe Mode', 'Administrator access', 'Members &amp; Officers', 'Restricted', 'Background processing', 'Paused', 'Shotcaller Voice', 'Operational', 'Run integrity check', 'Temporary Emergency Override', 'Override Safe Mode', 'override resets on restart'])
    assert.ok(out.includes(s), 'missing ' + s);
  assert.ok(out.includes('stale &lt;state&gt;'), 'diagnostic escaped');
  h.run("ACTIONS['pa-override']()");
  const dlg = h.node('#dlg').innerHTML;
  assert.ok(dlg.includes('Warning') && dlg.includes('name="reason"') && dlg.includes('minlength="10"') && dlg.includes('Type OVERRIDE to confirm'));
  await h.run(`FORMS['pa-override'](null, { reason: 'Raid tonight, reminders needed', confirm: 'yes' })`);
  assert.ok(!h.calls.some((x) => x.url.includes('/override')), 'no request without the typed confirmation');
  await h.run(`FORMS['pa-override'](null, { reason: 'Raid tonight, reminders needed', confirm: 'OVERRIDE' })`);
  assert.deepEqual(h.calls.find((x) => x.url.includes('/override')).body, { reason: 'Raid tonight, reminders needed', confirm: true });
  // restricted recovery: no override button
  const r = ui({ '/api/admin/retention': RET, '/api/admin/maintenance': MNT({ code: 'state-missing', restrictedRecovery: true }) });
  r.panels(); await r.settle();
  assert.ok(r.panels().includes('Restricted recovery') && !r.panels().includes('data-act="pa-override"'));
});

test('global integrity banner for administrators while Safe Mode / override is active', () => {
  const h = ui({});
  h.run("S.maintenance = { safeMode: true, code: 'state-missing', override: null }; AFTER_RENDER[AFTER_RENDER.length - 1]('dashboard');");
  assert.match(h.nodes.get('banner').innerHTML, /Privacy Safe Mode/);
  h.run("S.maintenance = { safeMode: true, code: 'state-rollback', override: { active: true } }; AFTER_RENDER[AFTER_RENDER.length - 1]('dashboard');");
  assert.match(h.nodes.get('banner').innerHTML, /Emergency override active/);
  assert.match(h.nodes.get('banner').className, /pa-banner-override/);
  h.run("S.maintenance = { safeMode: false }; AFTER_RENDER[AFTER_RENDER.length - 1]('dashboard');");
  assert.equal(h.nodes.get('banner'), undefined, 'removed in normal operation');
  const n = ui({}, { admin: false });
  n.run("S.maintenance = { safeMode: true, code: 'x' }; AFTER_RENDER[AFTER_RENDER.length - 1]('dashboard');");
  assert.equal(n.nodes.get('banner'), undefined, 'not for non-admins');
});
