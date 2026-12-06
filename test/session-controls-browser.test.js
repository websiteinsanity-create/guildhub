'use strict';
// Session controls 2026-12-03 (SHOTCALLER-LIVE-SESSION-CONTROLS-REPAIR), browser evidence through the NORMAL GuildHub
// Session tab (#/shotcaller) in real Chromium, desktop 1440 and mobile 390: Add party channel, Move players to parties,
// Stop session with Move / Disconnect / Cancel, the Alliance Bridge stop, pause/resume, member access and a stale
// session. Real GuildHub process + REAL Shotcaller code (api, lifecycle, session, janitor, runtime/bridge) with a
// simulated Discord (test/joint/sc-live-world.js). For every action: before/after screenshots and the before/after
// voice-channel and player state. Evidence goes to $SESSION_CONTROLS_EVIDENCE (default: a temp directory).
// Run: SHOTCALLER_TREE=<shotcaller with node_modules> NODE_PATH=$(npm root -g) npm run test:browser-session-controls
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, SKIP: NO_SC } = require('./joint/session-controls-fixture');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* skipped below */ }
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const SKIP = NO_SC || (!chromium || !fs.existsSync(CHROME) ? 'Playwright or Chromium not available' : false);
const OUT = process.env.SESSION_CONTROLS_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'session-controls-evidence-'));
const VIEWPORTS = [['desktop-1440', { width: 1440, height: 900 }], ['mobile-390', { width: 390, height: 844 }]];
const evidence = [];
let browser;

before(async () => { if (SKIP) return; browser = await chromium.launch({ executablePath: CHROME }); fs.mkdirSync(OUT, { recursive: true }); });
after(async () => {
  if (browser) await browser.close();
  if (!SKIP) fs.writeFileSync(path.join(OUT, 'state-evidence.json'), JSON.stringify(evidence, null, 2));
});

async function open(t, token, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  if (token) await ctx.addCookies([{ name: 'gh_session', value: token, url: t.g.base }]);
  const reqs = [], errors = [];
  ctx.on('request', (r) => reqs.push({ url: r.url(), method: r.method() }));
  await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === new URL(t.g.base).origin ? route.continue() : route.abort('blockedbyclient')));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(t.g.base + '/#/shotcaller');
  await page.waitForSelector('#main > *');
  await page.waitForLoadState('networkidle').catch(() => {});
  return { ctx, page, reqs, errors };
}
const shot = async (page, name) => { await page.waitForTimeout(150); await page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true }); return name + '.png'; };
const apiCalls = (reqs) => reqs.filter((r) => new URL(r.url).pathname.startsWith('/api/shotcaller/') && r.method !== 'GET').map((r) => r.method + ' ' + new URL(r.url).pathname);
const external = (reqs, base) => reqs.filter((r) => new URL(r.url).origin !== new URL(base).origin);
// Waits for a visible toast whose text matches (an earlier toast may still be on screen) and returns its text.
const toastMatch = async (page, re) => {
  await page.waitForFunction((src) => { const t = document.querySelector('#toast'); return t && !t.classList.contains('hidden') && new RegExp(src).test(t.textContent); }, re.source, { timeout: 10000 });
  return page.locator('#toast').textContent();
};
async function record(vp, action, t, fn) {
  const before = t.w.state();
  const out = await fn();
  evidence.push({ viewport: vp, action, before, after: t.w.state(), ...out });
}
const ui = (name, fn) => test(name, { skip: SKIP, timeout: 180000 }, fn);

for (const [vp, viewport] of VIEWPORTS) {
  ui(`${vp}: Add party channel adds one channel with its own relay; capacity and repeated clicks are handled`, async () => {
    const t = await setup({ relays: 4 });
    const { ctx, page, reqs, errors } = await open(t, t.g.officer, viewport);
    try {
      await record(vp, 'add-party', t, async () => {
        const b = await shot(page, `${vp}-01-add-party-before`);
        assert.equal(await page.locator('.sc-channel').count(), 3);
        const btn = page.getByRole('button', { name: 'Add party channel' });
        // Hold the Discord side so the in-flight state is visible, and click repeatedly while it is held.
        let release; t.w.gate = new Promise((r) => { release = r; });
        await btn.click();
        await page.getByRole('button', { name: 'Adding party channel…' }).waitFor();
        const busy = await shot(page, `${vp}-02-add-party-in-progress`);
        assert.equal(await page.getByRole('button', { name: 'Adding party channel…' }).isDisabled(), true);
        await page.getByRole('button', { name: 'Adding party channel…' }).click({ force: true, trial: false }).catch(() => {});
        t.w.gate = null; release();
        assert.match(await toastMatch(page, /Party channel added: Party 4/), /Party channel added: Party 4/);
        await page.locator('.sc-channel h3', { hasText: 'Party 4' }).waitFor();
        const a = await shot(page, `${vp}-03-add-party-after`);
        assert.equal(await page.locator('.sc-channel').count(), 4);
        assert.equal(t.w.log.filter((x) => x[0] === 'create').length, 1, 'one channel created despite repeated clicks');
        return { screenshots: [b, busy, a], api: apiCalls(reqs) };
      });
      const s = t.w.state();
      assert.deepEqual(s.session.channels, ['Raid Lead', 'Party 2', 'Party 3', 'Party 4']);
      assert.deepEqual(s.session.relaySlots, [0, 1, 2, 3]);
      assert.deepEqual(s.ours['Party 2'], ['Hugo']); assert.deepEqual(s.ours['Raid Lead'], ['Rook']);
      // Capacity: all 4 relay bots are in use - the error is shown, nothing changes.
      await record(vp, 'add-party-capacity', t, async () => {
        await page.getByRole('button', { name: 'Add party channel' }).click();
        const msg = await toastMatch(page, /No available relay bot/);
        const a = await shot(page, `${vp}-04-add-party-capacity-error`);
        assert.equal(await page.locator('.sc-channel').count(), 4);
        return { screenshots: [a], message: msg };
      });
      assert.deepEqual(external(reqs, t.g.base), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); await t.close(); }
  });

  ui(`${vp}: Move players to parties moves only eligible assigned players from the chosen staging channel`, async () => {
    const t = await setup();
    const { ctx, page, reqs, errors } = await open(t, t.g.officer, viewport);
    try {
      await record(vp, 'distribute', t, async () => {
        const b = await shot(page, `${vp}-05-distribute-before`);
        await page.getByRole('button', { name: 'Move players to parties' }).click();
        await page.locator('form[data-form="sc-distribute"]').waitFor();
        assert.match(await page.locator('#dlg').textContent(), /Siege North.*4 players are assigned to 3 party channels/s);
        await page.selectOption('form[data-form="sc-distribute"] select[name="sourceChannelId"]', { label: 'Staging' });
        const dlg = await shot(page, `${vp}-06-distribute-dialog`);
        await page.getByRole('button', { name: 'Move players', exact: true }).click();
        assert.match(await toastMatch(page, /3 moved · 0 skipped/), /3 moved · 0 skipped/);
        await page.locator('.sc-distribution-result').waitFor();
        const note = await page.locator('.sc-distribution-result').textContent();
        assert.match(note, /3 moved.*Staging.*0 skipped.*2 unassigned stayed in Staging.*1 assigned not in Staging/s);
        const a = await shot(page, `${vp}-07-distribute-after`);
        return { screenshots: [b, dlg, a], resultNote: note.replace(/\s+/g, ' ').trim(), api: apiCalls(reqs) };
      });
      const s = t.w.state().ours;
      assert.deepEqual(s['Raid Lead'], ['Ayla', 'Rook']); assert.deepEqual(s['Party 2'], ['Bram', 'Hugo']); assert.deepEqual(s['Party 3'], ['Cleo']);
      assert.deepEqual(s.Staging, ['Esme', 'Gale', 'Relay Bot (bot)']); assert.deepEqual(s.Lounge, ['Dax']);
      assert.deepEqual(t.w.state().alliance, { 'Alliance Hall': ['Partner'] });
      // Pause / resume afterwards: nobody moves, the controls keep working.
      await record(vp, 'pause-resume', t, async () => {
        const before = JSON.stringify(t.w.state().ours);
        await page.getByRole('button', { name: 'Pause session' }).click();
        await page.getByRole('heading', { name: 'Session paused' }).waitFor();
        const p = await shot(page, `${vp}-08-paused`);
        await page.getByRole('button', { name: 'Resume session' }).click();
        await page.getByRole('heading', { name: 'Live session' }).waitFor();
        assert.equal(JSON.stringify(t.w.state().ours), before, 'pause/resume moved nobody');
        return { screenshots: [p] };
      });
      assert.deepEqual(external(reqs, t.g.base), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); await t.close(); }
  });

  ui(`${vp}: Stop session - Cancel does nothing, Move takes players to the chosen channel of this server`, async () => {
    const t = await setup();
    const { ctx, page, reqs, errors } = await open(t, t.g.officer, viewport);
    try {
      await record(vp, 'stop-cancel', t, async () => {
        const before = JSON.stringify(t.w.state());
        await page.getByRole('button', { name: 'Stop session' }).click();
        await page.locator('form[data-form="sc-stop-options"]').waitFor();
        const dlg = await shot(page, `${vp}-09-stop-dialog`);
        const n = apiCalls(reqs).length;
        await page.locator('form[data-form="sc-stop-options"]').getByRole('button', { name: 'Cancel' }).click();
        await page.waitForTimeout(400);
        assert.equal(apiCalls(reqs).length, n, 'Cancel sends nothing');
        assert.equal(JSON.stringify(t.w.state()), before, 'Cancel changes nothing');
        return { screenshots: [dlg] };
      });
      await record(vp, 'stop-move', t, async () => {
        const b = await shot(page, `${vp}-10-stop-move-before`);
        await page.getByRole('button', { name: 'Stop session' }).click();
        const form = page.locator('form[data-form="sc-stop-options"]');
        await form.waitFor();
        assert.equal(await form.locator('input[name="mode"][value="move"]').isChecked(), true, 'the configured default destination preselects Move');
        assert.equal(await form.locator('select[name="destinationId"] option:checked').textContent(), 'Lobby');
        const options = await form.locator('select[name="destinationId"] option').allTextContents();
        assert.ok(!options.includes('Alliance Hall') && !options.includes('Party 2'), 'no partner-guild or managed channel offered');
        const dlg = await shot(page, `${vp}-11-stop-move-dialog`);
        await form.getByRole('button', { name: 'Stop session' }).click();
        assert.match(await toastMatch(page, /Players were moved/), /Players were moved/);
        await page.getByRole('heading', { name: 'No active session' }).waitFor();
        const a = await shot(page, `${vp}-12-stop-move-after`);
        return { screenshots: [b, dlg, a], api: apiCalls(reqs) };
      });
      const s = t.w.state();
      assert.equal(s.session.active, false);
      assert.deepEqual(s.ours.Lobby, ['Hugo']); assert.deepEqual(s.ours['Raid Lead'], ['Rook']);
      assert.equal(s.ours['Party 2'], undefined); assert.equal(s.ours['Party 3'], undefined);
      assert.deepEqual(s.alliance, { 'Alliance Hall': ['Partner'] });
      assert.deepEqual(external(reqs, t.g.base), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); await t.close(); }
  });

  ui(`${vp}: Stop session with Disconnect disconnects only the players in the created party channels`, async () => {
    const t = await setup();
    const { ctx, page, reqs, errors } = await open(t, t.g.officer, viewport);
    try {
      await record(vp, 'stop-disconnect', t, async () => {
        const b = await shot(page, `${vp}-13-stop-disconnect-before`);
        await page.getByRole('button', { name: 'Stop session' }).click();
        const form = page.locator('form[data-form="sc-stop-options"]');
        await form.locator('input[name="mode"][value="disconnect"]').check();
        const dlg = await shot(page, `${vp}-14-stop-disconnect-dialog`);
        await form.getByRole('button', { name: 'Stop session' }).click();
        assert.match(await toastMatch(page, /Players were disconnected/), /Players were disconnected/);
        await page.getByRole('heading', { name: 'No active session' }).waitFor();
        const a = await shot(page, `${vp}-15-stop-disconnect-after`);
        return { screenshots: [b, dlg, a], api: apiCalls(reqs) };
      });
      const s = t.w.state();
      assert.deepEqual(t.w.log.filter((x) => x[0] === 'disconnect').map((x) => x[2]), ['700000000000000008']);
      assert.deepEqual(s.ours['Raid Lead'], ['Rook']); assert.deepEqual(s.ours.Staging, ['Ayla', 'Bram', 'Cleo', 'Esme', 'Gale', 'Relay Bot (bot)']);
      assert.deepEqual(s.alliance, { 'Alliance Hall': ['Partner'] });
      assert.deepEqual(external(reqs, t.g.base), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); await t.close(); }
  });

  ui(`${vp}: Alliance Bridge enabled - the stop dialog keeps the bridge choice; Keep Bridge Waiting with Disconnect`, async () => {
    const t = await setup({ bridge: true });
    const { ctx, page, reqs, errors } = await open(t, t.g.officer, viewport);
    try {
      await record(vp, 'stop-bridge-keep', t, async () => {
        await page.getByRole('button', { name: 'Stop session' }).click();
        const form = page.locator('form[data-form="sc-stop-options"]');
        await form.waitFor();
        assert.match(await form.textContent(), /Alliance Bridge.*Keep Bridge Waiting.*End Alliance Bridge/s);
        await form.locator('input[name="mode"][value="disconnect"]').check();
        await form.getByRole('button', { name: 'Stop session' }).click();   // bridge choice missing: the browser requires it
        assert.equal(await form.isVisible(), true, 'not submitted without a bridge choice');
        await form.locator('input[name="bridgeChoice"][value="keep"]').check();
        const dlg = await shot(page, `${vp}-16-stop-bridge-dialog`);
        await form.getByRole('button', { name: 'Stop session' }).click();
        assert.match(await toastMatch(page, /Players were disconnected/), /Players were disconnected/);
        await page.getByRole('heading', { name: 'No active session' }).waitFor();
        const a = await shot(page, `${vp}-17-stop-bridge-after`);
        return { screenshots: [dlg, a], api: apiCalls(reqs), bridgeDesiredAfter: t.w.runtime.bridge.desired };
      });
      assert.equal(t.w.runtime.bridge.desired, true, 'Keep Bridge Waiting keeps the bridge');
      assert.deepEqual(t.w.state().alliance, { 'Alliance Hall': ['Partner'] });
      assert.equal(t.w.log.filter((x) => x[1] === '222222222222222222').length, 0, 'nothing happened in the partner guild');
      assert.deepEqual(external(reqs, t.g.base), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); await t.close(); }
  });

  ui(`${vp}: a stale session is refused in the UI; members cannot open the Session tab`, async () => {
    const t = await setup();
    const { ctx, page, reqs, errors } = await open(t, t.g.officer, viewport);
    try {
      await record(vp, 'stale-session', t, async () => {
        await page.getByRole('button', { name: 'Move players to parties' }).click();
        const form = page.locator('form[data-form="sc-distribute"]');
        await form.waitFor();
        await page.selectOption('form[data-form="sc-distribute"] select[name="sourceChannelId"]', { label: 'Staging' });
        t.w.session.sessionId = 'live-session-2';           // the session was replaced meanwhile (e.g. restarted elsewhere)
        await form.getByRole('button', { name: 'Move players', exact: true }).click();
        const msg = await toastMatch(page, /changed/i);
        const a = await shot(page, `${vp}-18-stale-session-refused`);
        assert.equal(t.w.log.filter((x) => x[0] === 'move').length, 0, 'nobody moved');
        return { screenshots: [a], message: msg };
      });
      assert.deepEqual(external(reqs, t.g.base), []); assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
    const m = await open(t, t.g.member, viewport);
    try {
      await record(vp, 'member-access', t, async () => {
        // A member is not taken to the Session tab: no Shotcaller navigation entry and no session control anywhere.
        assert.equal(await m.page.locator('#nav-links a[data-nav="shotcaller"]').count(), 0);
        assert.equal(await m.page.locator('.sc-workspace').count(), 0);
        for (const name of ['Add party channel', 'Move players to parties', 'Stop session']) assert.equal(await m.page.getByRole('button', { name }).count(), 0, name);
        const a = await shot(m.page, `${vp}-19-member-no-access`);
        return { screenshots: [a] };
      });
    } finally { await m.ctx.close(); await t.close(); }
  });
}
