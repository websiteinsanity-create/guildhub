'use strict';
// C09 browser evidence: integrated Administration V4.1 and SupportAI UI in real Chromium against a real GuildHub process
// (fake Discord, fictional people, no network). Every non-same-origin request is recorded and aborted and must not occur.
// Covers desktop 1440 and mobile 390: Administration categories, sidebar anchoring, save/discard, drafts, retention
// discard without writes, management detail, session-only backup history, role scopes, SupportAI navigation and sign-out.
// The Shotcaller resolve UI is out of scope (owner instruction 30.11.2026: Work implements it).
// Screenshots go to $C09_EVIDENCE (default ../evidence/c09).
// Run: NODE_PATH=$(npm root -g) CHROME_PATH=/usr/bin/google-chrome node --test test/c09-admin-support-browser.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* skipped below */ }
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const SKIP = !chromium || !fs.existsSync(CHROME) ? 'Playwright or Chromium not available' : false;
const OUT = process.env.C09_EVIDENCE || path.join(__dirname, '..', 'evidence', 'c09');

const GUILD = '111111111111111111';
const U = { BOTH: '795000000000000001', OFF: '795000000000000002', MEM: '795000000000000003', ADM: '795000000000000004' };
const VIEWPORTS = [['desktop-1440', { width: 1440, height: 900 }], ['mobile-390', { width: 390, height: 844 }]];
let G, browser;
const C = {};

before(async () => {
  if (SKIP) return;
  const joinedAt = new Date(Date.now() - 30 * 864e5).toISOString();
  const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString() });
  G = await startGuild({ seed: { nextId: 100,
    users: { [U.BOTH]: user(U.BOTH, 'Astra'), [U.OFF]: user(U.OFF, 'Orla'), [U.MEM]: user(U.MEM, 'Mirel'), [U.ADM]: user(U.ADM, 'Admy') },
    members: [
      { id: 10, owner: U.MEM, name: 'Mirel', role: 'DPS', rank: 'Member', active: true, joinedAt, builds: [] },
      { id: 11, owner: U.OFF, name: 'Orla', role: 'Healer', rank: 'Officer', active: true, joinedAt, builds: [] },
      { id: 12, owner: U.BOTH, name: 'Astra', role: 'Tank', rank: 'Officer', active: true, joinedAt, builds: [] }],
    events: [], points: [], leaves: [], applications: [],
    settings: { officerUserIds: [], coachUserIds: [], applications: { enabled: true }, branding: { name: 'Synthetic Guild', tagline: 'Fictional tagline', announcement: 'Synthetic announcement' } } },
    secret: 'c09-browser-secret-not-real', guild: GUILD,
    env: { DISCORD_ADMIN_USER_IDS: `${U.BOTH},${U.ADM}`, DISCORD_OFFICER_USER_IDS: `${U.BOTH},${U.OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  C.BOTH = await G.login(U.BOTH); C.OFF = await G.login(U.OFF); C.MEM = await G.login(U.MEM); C.ADM = await G.login(U.ADM);
  browser = await chromium.launch({ executablePath: CHROME });
  fs.mkdirSync(OUT, { recursive: true });
});
after(async () => { if (browser) await browser.close(); if (G) await G.close(); });

async function session(cookie, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true });
  if (cookie) await ctx.addCookies([{ name: 'gh_session', value: cookie.split('=').slice(1).join('='), url: G.base }]);
  const reqs = [];
  ctx.on('request', (r) => reqs.push({ url: r.url(), method: r.method(), type: r.resourceType(), at: Date.now() }));
  await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === new URL(G.base).origin ? route.continue() : route.abort('blockedbyclient')));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, reqs, errors };
}
const external = (reqs) => reqs.filter((r) => new URL(r.url).origin !== new URL(G.base).origin);
const api = (reqs) => reqs.filter((r) => new URL(r.url).pathname.startsWith('/api/')).map((r) => r.method + ' ' + new URL(r.url).pathname);
const settle = (page) => page.waitForLoadState('networkidle').catch(() => {});
async function go(page, hash) { await page.goto(G.base + '/' + hash); await page.waitForSelector('#main > *'); await settle(page); }
const shot = async (page, name) => { await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(150); await page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true }); };
const box = async (page, sel) => { const r = await page.locator(sel).boundingBox(); return r && [r.x, r.y, r.width, r.height].map(Math.round); };
const navKeys = (page) => page.$$eval('#nav-links a[data-nav]', (as) => as.map((a) => a.dataset.nav));
const tab = (page, k) => page.locator(`.iau-nav [data-key="${k}"]`);
async function openTile(page, k, t) {
  await tab(page, k).click();
  await page.locator(`.iau-tile[data-key="${k}"][data-tile="${t}"]`).click();
  const d = page.locator(`[data-iau-category="${k}"] [data-iau-detail="${t}"]`);
  await d.waitFor({ state: 'visible' });
  return d;
}

test('C09 Administration (administrator + officer): seven categories, anchored sidebar, branding save/discard and drafts, retention discard without writes, management detail, session backup history', { skip: SKIP, timeout: 180000 }, async () => {
  for (const [label, viewport] of VIEWPORTS) {
    const { ctx, page, reqs, errors } = await session(C.BOTH, viewport);
    try {
      await go(page, '#/admin');
      await page.locator('.iau-root').waitFor();
      const cats = await page.$$eval('.iau-nav button', (b) => b.map((x) => x.dataset.key));
      assert.deepEqual(cats, ['overview', 'guild', 'access', 'operations', 'connectivity', 'protection', 'maintenance']);
      const mobile = viewport.width < 860;
      const rail0 = await box(page, '#guild-navigation'), main0 = await box(page, '#main');
      if (!mobile) { assert.equal(rail0[0], 0, 'sidebar anchored at x=0'); assert.equal(rail0[1], 0, 'sidebar anchored at y=0'); }
      for (const k of cats) {
        await tab(page, k).click();
        await page.locator(`[data-iau-category="${k}"]`).waitFor({ state: 'visible' });
        assert.equal(await tab(page, k).getAttribute('aria-current'), 'page');
        if (!mobile) assert.deepEqual(await box(page, '#guild-navigation'), rail0, `sidebar bounds unchanged on ${k}`);
        assert.deepEqual((await box(page, '#main')).slice(0, 1), main0.slice(0, 1), `content not shifted on ${k}`);
        await shot(page, `${label}-category-${k}`);
      }
      if (mobile) {   // drawer opens and closes without shifting the content
        await page.click('#nav-mobile-toggle');
        await page.locator('#guild-navigation').waitFor({ state: 'visible' });
        await page.waitForTimeout(350);
        await shot(page, `${label}-drawer-open`);
        await page.click('#nav-mobile-close');
        await page.waitForTimeout(350);
        assert.deepEqual((await box(page, '#main')).slice(0, 1), main0.slice(0, 1));
      }

      // Identity & Branding: draft, preview, draft kept across category changes, discard, save.
      let d = await openTile(page, 'guild', 'identity');
      const name = d.locator('form[data-form="iau-branding"] input[name="name"]');
      assert.equal(await name.inputValue(), 'Synthetic Guild');
      assert.equal(await d.locator('[data-iau-dirty="branding"]').textContent(), 'No unsaved changes');
      await name.fill('Draft Guild Name');
      assert.equal(await d.locator('[data-iau-dirty="branding"]').textContent(), 'Unsaved changes');
      assert.equal(await d.locator('[data-iau-preview-name]').textContent(), 'Draft Guild Name', 'synchronized preview');
      await shot(page, `${label}-identity-draft`);
      await tab(page, 'operations').click();
      d = await openTile(page, 'guild', 'identity');
      assert.equal(await name.inputValue(), 'Draft Guild Name', 'draft kept across categories');
      await d.locator('[data-act="iau-discard"][data-kind="branding"]').click();
      assert.equal(await name.inputValue(), 'Synthetic Guild', 'discard restores the saved value');
      assert.equal(await d.locator('[data-iau-dirty="branding"]').textContent(), 'No unsaved changes');
      const tag = d.locator('form[data-form="iau-branding"] input[name="tagline"]');
      const tagValue = `Saved tagline ${label}`;
      await tag.fill(tagValue);
      await d.locator('form[data-form="iau-branding"] .iau-savebar button.primary').click();
      await page.waitForFunction((v) => S.settings.branding.tagline === v, tagValue);
      assert.equal((await G.api('GET', '/api/state', { cookie: C.BOTH })).json.settings.branding.tagline, tagValue, 'saved on the server');

      // Dashboard Content: separate announcement save bar.
      d = await openTile(page, 'guild', 'dashboard');
      assert.ok(await d.locator('form[data-form="iau-announcement"]').isVisible());
      await shot(page, `${label}-dashboard-content`);

      // Retention: discard reverts to the server-returned days (data-iau-saved) without any write.
      d = await openTile(page, 'protection', 'retention');
      const input = d.locator('form[data-form="pa-retention"] input[name="memberData"]');
      await input.waitFor();
      const saved = await input.getAttribute('data-iau-saved');
      assert.equal(await input.inputValue(), saved);
      const before = reqs.length;
      await input.fill(String(Number(saved) === 10 ? 11 : 10));
      await input.dispatchEvent('input');
      assert.equal(await d.locator('[data-iau-config-dirty]').textContent(), 'Unsaved changes');
      await shot(page, `${label}-retention-draft`);
      await d.locator('[data-act="iau-config-discard"]').click();
      assert.equal(await input.inputValue(), saved, 'discard restores the server value');
      assert.equal(await d.locator('[data-iau-config-dirty]').textContent(), 'No unsaved changes');
      await settle(page);
      assert.deepEqual(api(reqs.slice(before)).filter((r) => !r.startsWith('GET ')), [], 'discard sends no write');

      // Management workspace: role table, provenance labelled unavailable, detail replaces table and returns.
      d = await openTile(page, 'access', 'officer');
      await d.locator('.iau-roster-table').waitFor({ state: 'visible' });
      assert.match(await d.locator('.iau-roster-table').textContent(), /source unavailable/);
      await shot(page, `${label}-management-table`);
      await d.locator('.iau-roster-table [data-act="iau-role-details"]').first().click();
      await d.locator('.iau-role-details').waitFor({ state: 'visible' });
      assert.equal(await d.locator('.iau-roster-table').isHidden(), true);
      assert.ok(await d.locator('form[data-form="officers"]').count() === 1, 'admin-only Officers form inside the detail');
      await shot(page, `${label}-management-detail`);
      await d.locator('[data-act="iau-role-close"]').click();
      await d.locator('.iau-roster-table').waitFor({ state: 'visible' });

      // Backup Management: export -> session-only history row and details; no server inventory claimed.
      d = await openTile(page, 'maintenance', 'backup');
      assert.match(await d.textContent(), /Exports initiated in this browser session only/);
      const [dl] = await Promise.all([page.waitForEvent('download'), d.locator('[data-act="iau-export"]').click()]);
      assert.match(dl.suggestedFilename(), /^guild-backup-\d{4}-\d{2}-\d{2}\.json$/);
      await page.locator('[data-iau-category="maintenance"] [data-iau-detail="backup"] [data-act="iau-backup-detail"]').first().click();
      const det = page.locator('[data-iau-backup-detail]');
      await det.waitFor({ state: 'visible' });
      assert.match(await det.textContent(), /Storage verification\s*Not verified/);
      await shot(page, `${label}-backup-management`);

      assert.deepEqual(external(reqs).map((r) => r.url), [], 'no external request');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('C09 Administration scopes: non-officer administrator (admin-only panels), officer without admin, member', { skip: SKIP, timeout: 120000 }, async () => {
  for (const [label, viewport] of VIEWPORTS) {
    // Non-officer administrator (R9 K2/P1/P4).
    let s = await session(C.ADM, viewport);
    try {
      await go(s.page, '#/admin');
      await s.page.locator('.iau-root').waitFor();
      assert.deepEqual(await s.page.$$eval('.iau-nav button', (b) => b.map((x) => x.dataset.key)), ['overview', 'access', 'protection', 'maintenance']);
      await tab(s.page, 'access').click();
      assert.deepEqual(await s.page.$$eval('.iau-tile[data-key="access"]', (b) => b.map((x) => x.dataset.tile)), ['officer']);
      const d = await openTile(s.page, 'maintenance', 'backup');
      assert.equal(await d.locator('[data-act="iau-export"]').count(), 1, 'admin-only Backup export');
      await shot(s.page, `${label}-scope-admin-only`);
      for (const k of ['shotcaller', 'diagnostics', 'auditlog']) assert.ok(!(await navKeys(s.page)).includes(k), `non-officer admin: no ${k}`);
      assert.ok((await navKeys(s.page)).includes('admin'));
      assert.deepEqual(external(s.reqs), []); assert.deepEqual(s.errors, []);
    } finally { await s.ctx.close(); }
    // Officer without admin: all categories, no admin-only or privacy panels.
    s = await session(C.OFF, viewport);
    try {
      await go(s.page, '#/admin');
      await s.page.locator('.iau-root').waitFor();
      assert.equal((await s.page.$$eval('.iau-nav button', (b) => b.length)), 7);
      const html = await s.page.locator('.iau-root').innerHTML();
      assert.ok(!html.includes('data-form="officers"') && !html.includes('iau-export') && !html.includes('Privacy Safe Mode'));
      await shot(s.page, `${label}-scope-officer`);
      assert.deepEqual(external(s.reqs), []); assert.deepEqual(s.errors, []);
    } finally { await s.ctx.close(); }
    // Member: no Admin in the menu; the hash falls back to the dashboard.
    s = await session(C.MEM, viewport);
    try {
      await go(s.page, '#/admin');
      assert.ok(!(await navKeys(s.page)).includes('admin'));
      assert.equal(await s.page.locator('.iau-root').count(), 0);
      assert.deepEqual(external(s.reqs), []); assert.deepEqual(s.errors, []);
    } finally { await s.ctx.close(); }
  }
});

async function supportCookie() {
  const gen = await G.api('POST', '/api/admin/support-access/generate', { cookie: C.BOTH, body: {} });
  assert.equal(gen.status, 200, gen.text);
  const sl = await fetch(G.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: G.base }, body: JSON.stringify({ username: 'SupportAI', code: gen.json.code }) });
  assert.equal(sl.status, 200);
  return sl.headers.getSetCookie().find((x) => x.startsWith('gh_session=')).split(';')[0];
}

test('C09 SupportAI: a blocked (409) technical view is shown as blocked - no override, no preview, no data', { skip: SKIP, timeout: 120000 }, async () => {
  // The fictional character name "Astra" also occurs in the time-zone list ("Europe/Astrakhan"), so the fail-closed detector
  // blocks the SupportAI configuration view (INS-026). This is the real server behaviour, not a stub.
  const cookie = await supportCookie();
  const cfg = await G.api('GET', '/api/config', { cookie });
  assert.equal(cfg.status, 409, 'precondition: configuration view blocked');
  for (const [label, viewport] of VIEWPORTS) {
    const { ctx, page, reqs, errors } = await session(cookie, viewport);
    try {
      await page.goto(G.base + '/#/admin');
      await page.locator('#login').waitFor({ state: 'visible' });
      assert.match(await page.locator('#login-err').textContent(), /^Blocked: anonymization of this technical view is not established \(INS-026\)\. No override or preview is available\.$/);
      assert.equal(await page.locator('#login-discord').isVisible(), false);
      assert.equal(await page.locator('#login-passcode').isVisible(), false);
      assert.equal(await page.locator('#app').isVisible(), false, 'no application view');
      assert.equal(await page.locator('[data-act*="override"], button:has-text("Override")').count(), 0, 'no override control');
      await settle(page);
      assert.deepEqual(api(reqs), ['GET /api/config'], 'nothing else requested after the block');
      await shot(page, `${label}-supportai-blocked`);
      assert.deepEqual(external(reqs), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  // R11 item 2 (post-C09 review, LOW C09 D3): the blocked view offers a sign-out that uses the existing POST /api/logout
  // and revokes that session (fresh session per viewport, so the precondition session above stays valid).
  for (const [label, viewport] of VIEWPORTS) {
    const own = await supportCookie();
    const { ctx, page, reqs, errors } = await session(own, viewport);
    try {
      await page.goto(G.base + '/#/admin');
      await page.locator('#login').waitFor({ state: 'visible' });
      assert.match(await page.locator('#login-err').textContent(), /^Blocked: /);
      const out = page.locator('#login button.btn[data-act="support-blocked-logout"]');
      assert.equal(await out.count(), 1, 'blocked view has a sign-out control');
      assert.equal(await out.isVisible(), true);
      assert.equal((await out.textContent()).trim(), 'Sign out');
      await shot(page, `${label}-supportai-blocked-signout`);
      await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname === '/api/logout' && r.request().method() === 'POST'), out.click()]);
      await out.waitFor({ state: 'hidden' });
      assert.ok(api(reqs).includes('POST /api/logout'), 'existing logout route used');
      assert.equal(await out.isVisible(), false, 'sign-out control gone after signing out');
      assert.equal(await page.locator('#login-err').textContent(), '', 'blocked notice cleared after signing out');
      assert.equal((await G.api('GET', '/api/state', { cookie: own })).status, 401, `${label}: the support session is revoked`);
      assert.deepEqual(external(reqs), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  // A new support code revokes earlier support access, so check the unblock below with a fresh support session.
  const cookieAfter = await supportCookie();
  assert.equal((await G.api('GET', '/api/config', { cookie: cookieAfter })).status, 409, 'still blocked before the rename');
  // Unblock for the next test: rename the character (officer edit, real route).
  const r = await G.api('PUT', '/api/members/12', { cookie: C.BOTH, body: { name: 'Brenna' } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await G.api('GET', '/api/config', { cookie: cookieAfter })).status, 200, 'configuration view no longer blocked');
});

test('C09 SupportAI: technical diagnostics only, no personal pages, no attendance statistics or Shotcaller, cleared on sign-out', { skip: SKIP, timeout: 120000 }, async () => {
  for (const [label, viewport] of VIEWPORTS) {
    const cookie = await supportCookie();
    const { ctx, page, reqs, errors } = await session(cookie, viewport);
    try {
      for (const hash of ['#/admin', '#/events', '#/profile', '#/shotcaller', '#/dashboard']) {
        await go(page, hash);
        if (hash === '#/admin') assert.equal(await page.evaluate(() => location.hash), '#/diagnostics', 'start() moves SupportAI to #/diagnostics');
        assert.equal(await page.evaluate(() => route().page), 'diagnostics', `${hash} renders diagnostics`);
        assert.equal(await page.locator('#nav-links a[data-nav="diagnostics"]').getAttribute('aria-current'), 'page');
        assert.equal(await page.locator('#main h1').first().textContent(), 'Diagnostics');
      }
      assert.deepEqual(await navKeys(page), ['diagnostics'], 'menu: diagnostics only');
      assert.equal(await page.locator('#nav-profile-links a[href="#/profile"]').count(), 0, 'no personal page link');
      assert.match(await page.locator('#who').textContent(), /Support · Read-only/);
      await page.click('[data-act="diag-refresh"]');
      await page.waitForFunction(() => DIAG.data || DIAG.error);
      await settle(page);
      const main = await page.locator('#main').innerHTML();
      assert.doesNotMatch(main, /href="#\/(events|shotcaller)|Run:|Session:|support-generate/);
      if (await page.evaluate(() => !!DIAG.error)) assert.match(main, /Blocked: anonymization|Technical diagnostics unavailable/);
      else assert.match(main, /Only the technical diagnostic report is available in this session/);
      await shot(page, `${label}-supportai-diagnostics`);
      const calls = api(reqs);
      assert.ok(!calls.some((c) => /attendance-stats|\/api\/shotcaller|\/api\/admin\/(retention|maintenance|audit$)/.test(c)), 'no restricted reads: ' + calls.join(', '));
      // sign-out clears the diagnostics and the session
      if (viewport.width < 860) { await page.click('#nav-mobile-toggle'); await page.waitForTimeout(350); }
      await page.click('#nav-profile-links [data-act="logout"]');
      await page.locator('#login').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => DIAG.data), null);
      assert.equal(await page.evaluate(() => S.user), null);
      assert.equal((await G.api('GET', '/api/state', { cookie })).status, 401, 'support session ended on the server');
      assert.deepEqual(external(reqs).map((r) => r.url), [], 'no external request');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});
