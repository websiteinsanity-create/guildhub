'use strict';
// Remediation r9 item 9 (K2, P1, P4): an administrator who is not an officer could reach only Admin > Privacy & Recovery,
// so the administrator-only Backup panel and Officers form (both admin.needAdmin on the server) were unreachable for
// them. They now see those panels too; no officer panel opens. Visibility only - the server enforces (r8-admin-permissions,
// r8-backup-admin). Rendered in a vm with the real app.js + features.js + privacy panels (same pattern as
// admin-privacy-ui.test.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function ui(user, extra = '') {
  const node = (k) => ({ id: k, innerHTML: '', textContent: '', className: '', style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, getClientRects: () => [{}], querySelectorAll: () => [], querySelector: () => null, appendChild() {}, append() {}, prepend() {}, remove() {}, closest: () => null, parentNode: { insertBefore() {} } });
  const storage = new Map();
  const c = { console, window: { innerWidth: 1440, matchMedia: () => ({ matches: false }), addEventListener() {}, requestAnimationFrame: (fn) => fn() },
    document: { activeElement: null, documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } }, body: node('body'), title: '', querySelector: node, querySelectorAll: () => [], addEventListener() {}, getElementById: () => null, createElement: () => node('el') },
    localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, URLSearchParams, location: { search: '', hash: '#/admin' },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' }) };
  vm.createContext(c);
  for (const f of ['app.js', 'features.js', 'privacy-reconcile.js', 'privacy-admin.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../public', f), 'utf8'), c);
  vm.runInContext(`S.cfg = { authMode: 'discord' }; S.user = ${JSON.stringify(user)}; S.users = [{ id: '797000000000000009', name: 'Otto' }]; S.settings.officerRoleIds = []; S.settings.officerUserIds = ['797000000000000009']; ${extra} render = () => {}; refresh = async () => {};`, c);
  return (s) => vm.runInContext(s, c);
}
const cats = (html) => [...html.matchAll(/data-act="admin-category" data-key="([^"]+)"/g)].map((m) => m[1]);

test('r9 item 9: a non-officer administrator sees the admin-only Backup panel and Officers form (plus Privacy & Recovery), nothing else', () => {
  const run = ui({ role: 'member', key: '797000000000000001', isAdmin: true });
  const html = run('VIEWS.admin()');
  assert.deepEqual(cats(html).sort(), ['people', 'privacy', 'tools'].sort(), 'categories: only those holding admin-only panels');
  assert.match(html, /data-form="officers"/, 'editable Officers form');
  assert.match(html, /data-act="export"/, 'Backup panel');
  assert.match(html, /data-admin-pane="privacy"(?![^>]*hidden)/, 'Privacy & Recovery stays the default pane');
  for (const s of ['data-form="coaches"', 'Appearance', 'data-form="mercset"']) assert.ok(!html.includes(s), `no officer panel: ${s}`);
});

test('r9 item 9: unchanged for officers (admin-only panels only for admins); members get nothing', () => {
  const off = ui({ role: 'officer', key: '797000000000000002', isAdmin: false });
  assert.equal(off('adminBackup()'), '', 'non-admin officer: no Backup panel');
  assert.ok(!off('officersAdmin()').includes('data-form="officers"'), 'non-admin officer: read-only Officers note');
  const both = ui({ role: 'officer', key: '797000000000000003', isAdmin: true });
  assert.ok(both('adminBackup()').includes('data-act="export"') && both('officersAdmin()').includes('data-form="officers"'));
  assert.match(ui({ role: 'member', key: '797000000000000004', isAdmin: false })('VIEWS.admin()'), /Officers only/);
});

test('r9 item 9: the Officers form is not offered when this account cannot list every chosen officer (no silent removal on save)', () => {
  const html = ui({ role: 'applicant', key: '797000000000000005', isAdmin: true }, 'S.users = [];')('VIEWS.admin()');
  assert.ok(!html.includes('data-form="officers"'));
  assert.match(html, /cannot be edited from this view/);
});
