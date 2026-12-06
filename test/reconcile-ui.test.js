'use strict';
// Admin > Privacy & Recovery > Backup Reconciliation (public/privacy-reconcile.js, UI concept 11). Rendered in a vm with
// the real app.js + features.js (same pattern as alliance-management-ui.test.js); the server enforces admin-only access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function ui(fetchImpl) {
  const nodes = new Map();
  const node = (k) => { if (!nodes.has(k)) nodes.set(k, { innerHTML: '', textContent: '', open: false, scrollTop: 0, scrollHeight: 100, clientHeight: 100, style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, getClientRects: () => [{}], querySelectorAll: () => [], querySelector: () => null, showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, remove() {}, appendChild() {}, append() {}, prepend() {}, closest: () => null }); return nodes.get(k); };
  const storage = new Map();
  const c = { console, window: { innerWidth: 1440, matchMedia: () => ({ matches: false }), addEventListener() {}, requestAnimationFrame: (fn) => fn() }, document: { activeElement: null, documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } }, body: node('body'), title: '', querySelector: node, querySelectorAll: () => [], addEventListener() {}, getElementById: () => null, createElement: () => node('el' + Math.random()) },
    localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }, setTimeout() {}, setInterval() {}, clearInterval() {}, URLSearchParams, location: { search: '', hash: '#/admin' }, fetch: fetchImpl || (() => new Promise(() => {})) };
  vm.createContext(c);
  for (const f of ['app.js', 'features.js', 'privacy-reconcile.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../public', f), 'utf8'), c);
  vm.runInContext('S.user = { role: "officer", key: "300000000000000003" }; render = () => { globalThis.__renders = (globalThis.__renders || 0) + 1; };', c);   // page redraw is not under test
  return { c, node, run: (s) => vm.runInContext(s, c) };
}
const PENDING = {
  pending: true, trigger: 'import', startedAt: '2026-11-25T10:00:00.000Z', discord: 'complete', discordCheckedAt: '2026-11-25T10:01:00.000Z', reviewMaxDays: 14,
  counts: { checked: 87, verified: 84, conflicts: 3, unavailable: 0, pending: 0, autoApplied: 2 },
  items: [
    { id: 'item-aaaaaaaa', name: 'Player A', status: 'conflict', reasons: [{ code: 'locked', text: 'Departed, kicked or banned before the restore - original lock time available' }], lockedAt: '2026-11-20T10:00:00.000Z', eraseAfter: '2026-12-04T10:00:00.000Z', options: ['delete', 'retain', 'review'] },
    { id: 'item-bbbbbbbb', name: 'Player <B>', status: 'conflict', reasons: [{ code: 'role-missing', text: 'Required guild role removed' }], lockedAt: null, eraseAfter: null, options: ['delete', 'review'] },
  ],
};

test('one "Privacy & Recovery" group inside Admin; the panel follows concept 11 (checked/verified/conflicts, per-record, bulk, confirm & continue)', () => {
  const h = ui();
  assert.equal(h.run("ADMIN_CATEGORIES.filter(c=>c[0]==='privacy').length"), 1);
  assert.equal(h.run("ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[1]"), 'Privacy & Recovery');
  assert.ok(h.run(`ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2][0]()`).includes('Loading'), 'first draw loads from the server');
  // the loaded state comes through the module's own loader (fetch resolves with the fixture)
  const h2 = ui(async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => PENDING, text: async () => JSON.stringify(PENDING) }));
  return (async () => {
    h2.run(`ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2][0]()`);
    await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
    const out = h2.run(`ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2][0]()`);
    for (const s of ['Backup Reconciliation', 'Checked', '87', 'Verified', '84', 'Conflicts', 'Select resolution', 'Resolution options', 'Bulk resolution', 'Delete conflicts', 'Confirm &amp; Continue', 'unresolved records remain locked'])
      assert.ok(out.includes(s), 'missing: ' + s + '\n' + out.slice(0, 400));
    assert.ok(out.includes('Player &lt;B&gt;'), 'names are escaped');
    assert.ok(!out.includes('Player <B>'));
    assert.ok(out.includes('class="stats"') && out.includes('class="stat"') && out.includes('class="btn sm danger"'), 'GuildHub design system classes');
  })();
});

test('resolution dialog offers remaining retention only with a trustworthy lock time, and bounds the review days', async () => {
  const h = ui(async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => PENDING, text: async () => JSON.stringify(PENDING) }));
  h.run(`ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2][0]()`);
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  h.run(`ACTIONS['rc-pick'](null, { id: 'item-aaaaaaaa' })`);
  const a = h.node('#dlg').innerHTML;
  assert.ok(a.includes('value="retain"') && a.includes('Remaining retention'));
  assert.ok(a.includes('max="14"'));
  h.run(`ACTIONS['rc-pick'](null, { id: 'item-bbbbbbbb' })`);
  const b = h.node('#dlg').innerHTML;
  assert.ok(!b.includes('value="retain"'), 'no remaining retention without the original lock time');
  assert.ok(b.includes('value="delete"') && b.includes('value="review"'));
  h.run(`ACTIONS['rc-bulk']()`);
  assert.ok(h.node('#dlg').innerHTML.includes('Type DELETE to confirm'), 'bulk delete needs a typed confirmation');
});

test('a non-admin officer sees the server\'s refusal, nothing else', async () => {
  const h = ui(async () => ({ ok: false, status: 403, headers: { get: () => 'application/json' }, json: async () => ({ error: 'Administrator only.' }), text: async () => '{"error":"Administrator only."}' }));
  h.run(`ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2][0]()`);
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  const out = h.run(`ADMIN_CATEGORIES.find(c=>c[0]==='privacy')[2][0]()`);
  assert.ok(out.includes('Administrator only.'), out);
  assert.ok(!out.includes('Select resolution'));
});
