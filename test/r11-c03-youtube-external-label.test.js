'use strict';
// R11 item 5 (post-C09 review, LOW C03): the "Open on YouTube" link in the VOD list must say VISIBLY that it leaves for an
// external site (not only in the tooltip / screen-reader text). Runs the real public/app.js in a VM (same fixture style as
// c09-support-technical-ui.test.js); no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function app() {
  const nodes = new Map();
  const node = (k) => { if (!nodes.has(k)) nodes.set(k, { id: k, innerHTML: '', textContent: '', style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null }); return nodes.get(k); };
  const c = { console, window: { innerWidth: 1440, matchMedia: () => ({ matches: false }), addEventListener() {}, requestAnimationFrame() {} },
    document: { activeElement: null, cookie: '', documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {} } }, body: node('body'), querySelector: (k) => (/youtube|ytimg/.test(k) ? null : node(k)), querySelectorAll: () => [], addEventListener() {}, getElementById: () => null },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, location: { search: '', hash: '#/vods' }, URLSearchParams,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, fetch: () => new Promise(() => {}) };
  vm.createContext(c);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'), c);
  vm.runInContext("S.user={key:'430000000000000001',role:'member'}; S.cfg={}; S.settings={};", c);
  return (s) => vm.runInContext(s, c);
}

test('R11 C03: "Open on YouTube" shows a visible "(external: YouTube)" label; link attributes and tooltip unchanged', () => {
  const run = app();
  const html = run(`vodRow({ id: 7, title: 'Synthetic VOD', url: 'https://www.youtube.com/watch?v=abcdefghijk', videoId: 'abcdefghijk', visibility: 'private', markers: [] })`);
  const link = html.match(/<a href="https:\/\/www\.youtube\.com[^"]*"[^>]*>([\s\S]*?)<\/a>/);
  assert.ok(link, 'the external link is rendered');
  assert.match(link[0], /target="_blank" rel="noopener noreferrer" class="muted small"/, 'same attributes and existing styles');
  assert.match(link[0], /title="Opens youtube\.com in a new tab: YouTube \(Google\) then receives your IP address and device information\."/, 'tooltip kept');
  const visible = link[1].replace(/<span class="sr-only">[\s\S]*?<\/span>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  assert.equal(visible, 'Open on YouTube ↗ (external: YouTube)', 'the external notice is visible text, not only a tooltip');
});
