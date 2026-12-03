'use strict';
// Ticket Center in Chromium (Playwright): GH-X10 note drafts across asynchronous refreshes and ticket switches, the
// officer-anonymization info in the ticket detail (UI concept 12) and the administrator Attachment Privacy Review
// (UI concept 13). Deterministic: the status PUT response is held by route interception and released by the test;
// re-renders are awaited by DOM identity, never by sleeps. Fictional people and IDs, fake Discord, no network.
// Needs Playwright + Chromium: NODE_PATH=$(npm root -g) CHROME_PATH=/usr/bin/google-chrome node --test test/tickets-browser.test.js
// Screenshots go to $TICKETS_SCREENS (default: ../evidence).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');
const { png, b64 } = require('./ticket-helpers');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* skipped below */ }
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const SKIP = !chromium || !fs.existsSync(CHROME) ? 'Playwright or Chromium not available' : false;
const OUT = process.env.TICKETS_SCREENS || path.join(__dirname, '..', 'evidence');

const GUILD = '111111111111111111', ROLE = '900000000000000001';
const id = (n) => '4000000000000001' + String(n).padStart(2, '0');
const U = { LEAD: id(1), OTTO: id(2), KIRA: id(3), VEX: id(4) };
let G, browser;
const C = {}, T = {};
const ok = async (method, p, cookie, body) => { const r = await G.api(method, p, { cookie, body }); assert.ok(r.status === 200, `${method} ${p} -> ${r.status} ${r.text}`); return r.json; };

before(async () => {
  if (SKIP) return;
  const users = {};
  G = await startGuild({ seed: { nextId: 100, users, members: [], events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [U.KIRA, U.VEX], branding: {} } },
    secret: 'tickets-browser-secret-not-real', guild: GUILD,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_OFFICER_USER_IDS: U.LEAD, DISCORD_ADMIN_USER_IDS: U.LEAD } });
  C.LEAD = await G.login(U.LEAD, []); C.OTTO = await G.login(U.OTTO, [ROLE]); C.KIRA = await G.login(U.KIRA, []); C.VEX = await G.login(U.VEX, []);
  for (const k of ['LEAD', 'OTTO', 'KIRA']) await ok('PUT', '/api/profile', C[k], { name: { LEAD: 'Leadra', OTTO: 'Otto', KIRA: 'Kira' }[k] }).catch(() => {});
  let t = await ok('POST', '/api/tickets', C.KIRA, { title: 'Attendance stuck after reconnect', type: 'Bug Report', description: 'Kira saw the list freeze after a reconnect.', steps: 'Start session\nReconnect' });
  t = await ok('POST', `/api/tickets/${t.id}/comments`, C.KIRA, { text: 'Reproduced on TEST.' });
  t = await ok('POST', `/api/tickets/${t.id}/comments`, C.VEX, { text: 'Checked the session log.' });
  t = await ok('POST', `/api/tickets/${t.id}/attachments`, C.KIRA, { rev: t.rev, name: 'capture.png', data: b64(png({ w: 320, h: 180, text: '' })) });
  t = await ok('POST', `/api/tickets/${t.id}/attachments`, C.KIRA, { rev: t.rev, name: 'client.log', data: b64(Buffer.from('21:04 Kira reconnect\n21:05 session restored\n')) });
  T.a = t.id;
  t = await ok('POST', '/api/tickets', C.OTTO, { title: 'Tooltip typo', type: 'General Feedback', description: 'Typo in the party tooltip.' });
  T.b = t.id;
  browser = await chromium.launch({ executablePath: CHROME });
  fs.mkdirSync(OUT, { recursive: true });
});
after(async () => { if (browser) await browser.close(); if (G) await G.close(); });

async function open(cookie, viewport, hash = '#/tickets') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await ctx.addCookies([{ name: 'gh_session', value: cookie.split('=').slice(1).join('='), url: G.base }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(G.base + '/' + hash);
  return { ctx, page, errors };
}
// Marks the current detail pane; resolves once it was replaced by a new render (deterministic, no sleep).
const markDetail = (page) => page.evaluate(() => { document.querySelector('#ticket-center .tc-detail').dataset.stale = '1'; });
const repainted = (page) => page.waitForFunction(() => { const d = document.querySelector('#ticket-center .tc-detail'); return d && !d.dataset.stale; });
async function selectTicket(page, tid, mobile) {
  if (mobile && await page.$('.tc-show-detail')) { await page.click('[data-tc="back"]'); }
  await page.click(`.tc-card[data-ticket="${tid}"]`);
  await page.waitForFunction((x) => document.querySelector('.tc-dhead .tc-idbadge')?.textContent === x, tid);
}

for (const [w, h] of [[1920, 1080], [1440, 900], [390, 844]]) {
  test(`GH-X10 @${w}px: an unsent note survives the held status response, the detail refresh and a ticket switch`, { skip: SKIP }, async () => {
    const { ctx, page, errors } = await open(C.OTTO, { width: w, height: h });
    try {
      const mobile = w < 760;
      await page.waitForSelector('.tc-card');
      await selectTicket(page, T.a, mobile);
      const cur = await ok('GET', `/api/tickets/${T.a}`, C.OTTO);
      const next = cur.transitions.find((s) => s !== cur.status && s !== 'Rejected' && s !== 'Resolved') || cur.transitions[0];
      // Hold the PUT response until the draft has been typed.
      let release, held;
      const heldP = new Promise((r) => { held = r; });
      await page.route('**/api/tickets/*', async (route) => {
        if (route.request().method() !== 'PUT') return route.continue();
        const resp = await route.fetch();
        held();
        await new Promise((r) => { release = r; });
        await route.fulfill({ response: resp });
      });
      await page.selectOption('.tc-meta select[data-field=status]', next);
      await heldP;
      const draft = `Draft written while the status save was pending (${w}px).`;
      await page.fill('.tc-note-form textarea', draft);
      await markDetail(page);
      release();
      await repainted(page);
      await page.waitForFunction((s) => document.querySelector('.tc-meta select[data-field=status]')?.value === s, next);
      assert.equal(await page.$eval('.tc-note-form textarea', (t) => t.value), draft, 'draft preserved after the asynchronous refresh');
      await page.unroute('**/api/tickets/*');
      // Ticket switch and back.
      await selectTicket(page, T.b, mobile);
      assert.equal(await page.$eval('.tc-note-form textarea', (t) => t.value), '', 'other ticket has its own (empty) draft');
      await selectTicket(page, T.a, mobile);
      assert.equal(await page.$eval('.tc-note-form textarea', (t) => t.value), draft, 'draft preserved across a ticket switch');
      // Sending it clears the draft and stores the note.
      await markDetail(page);
      await page.click('.tc-note-form button');
      await repainted(page);
      await page.waitForFunction((s) => [...document.querySelectorAll('.tc-note .tc-text')].some((n) => n.textContent === s), draft);
      assert.equal(await page.$eval('.tc-note-form textarea', (t) => t.value), '', 'sent draft cleared');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

// UI concepts 12 and 13 with real data: Kira is anonymized (Former officers > Anonymize now), Vex is demoted (window
// running). The administrator (allowlist) reviews in Admin > Privacy & Recovery; the blackout is drawn with the mouse
// on the canvas in Chromium and validated/re-encoded by the server.
test('concepts 12/13: officer anonymization info in the ticket detail and the admin Attachment Privacy Review (1440 + 390 px)', { skip: SKIP }, async () => {
  const kiraName = (await ok('GET', `/api/tickets/${T.a}`, C.LEAD)).createdBy;
  await ok('PUT', '/api/admin/officers', C.LEAD, { userIds: [] });                       // Kira and Vex demoted (D16)
  const rows = (await ok('GET', '/api/tickets/privacy', C.LEAD)).people;
  assert.equal(rows.filter((p) => p.state === 'demoted').length, 2, 'both demotions start a window');
  await ok('POST', '/api/tickets/privacy/anonymize', C.LEAD, { id: rows.find((p) => p.name === kiraName).id, confirm: true });
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    const { ctx, page, errors } = await open(C.LEAD, { width: w, height: h });
    try {
      await page.waitForSelector('.tc-card');
      if (w < 760 && await page.$('.tc-show-detail')) await page.click('[data-tc="back"]');
      await page.click(`.tc-card[data-ticket="${T.a}"]`);
      await page.waitForSelector('.tc-privacy-box');
      const box = await page.$eval('.tc-privacy-box', (b) => b.textContent);
      assert.match(box, /Not Available Officer/); assert.match(box, /attribution retained until/); assert.match(box, /wait for an administrator review/);
      if (w === 1440) assert.ok(await page.$('.tc-locked'), 'restricted screenshot shows a lock, no thumbnail request');   // redacted below
      await (await page.$('.tc-privacy-box')).scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(OUT, `ticket-officer-anonymization-${w}.png`), fullPage: false });
      // Admin > Privacy & Recovery > Attachment Privacy Review.
      await page.goto(G.base + '/#/admin');
      await page.click('[data-act="admin-category"][data-key="privacy"]');
      // The Admin page turns every panel into a fold (details); open the review panel like a user does.
      const fold = 'details[data-fold="adm:Attachment Privacy Review"]';
      await page.waitForSelector(fold);
      if (!await page.$eval(fold, (d) => d.open)) await page.click(fold + ' > summary');
      await page.waitForSelector(fold + ' .stats');
      const pane = await page.$eval(fold, (p) => p.textContent);
      assert.match(pane, /Pending/); assert.match(pane, /Restricted/); assert.match(pane, /Review deadline/);
      await (await page.$(fold)).scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(OUT, `admin-attachment-review-${w}.png`), fullPage: false });
      if (w === 1440) {
        await page.click(fold + ' [data-act="tr-open"][data-a]');
        await page.waitForFunction(() => { const c = document.querySelector('#dlg canvas.tr-canvas'); return c && c.width > 0; });
        const box2 = await (await page.$('#dlg canvas.tr-canvas')).boundingBox();
        await page.mouse.move(box2.x + box2.width * 0.2, box2.y + box2.height * 0.2);
        await page.mouse.down(); await page.mouse.move(box2.x + box2.width * 0.6, box2.y + box2.height * 0.7, { steps: 4 }); await page.mouse.up();
        await page.screenshot({ path: path.join(OUT, `admin-redact-dialog-${w}.png`) });
        const before = (await ok('GET', '/api/tickets/review', C.LEAD)).counts.pending;
        await page.click('#dlg [data-act="tr-redact"]');
        await page.waitForFunction((n) => { const v = document.querySelector('details[data-fold="adm:Attachment Privacy Review"] .stat .v'); return v && Number(v.textContent) === n - 1; }, before);
        const t = await ok('GET', `/api/tickets/${T.a}`, C.LEAD);
        const img = t.attachments.find((a) => a.kind === 'image');
        assert.equal(img.review, 'redacted', 'canvas blackout accepted and re-encoded by the server');
        assert.equal(img.ext, 'png');
      }
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});
