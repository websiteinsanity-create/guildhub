'use strict';
// Reproduces s4/evidence/ui16-*.png: starts this package's server on a temp DATA_DIR seeded with SYNTHETIC events
// (no real IDs), signs in as the passcode officer and captures the existing event page's voice-tracking panel
// (UI concept 16 status) at desktop and mobile sizes. Usage: NODE_PATH=<playwright dir> node evidence/ui16-screenshots.cjs
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { chromium } = require('playwright');
const root = path.join(__dirname, '..');
const now = Date.now(), iso = (m) => new Date(now + m * 60000).toISOString();
const vtBase = (extra) => ({ runId: 'r-' + Math.random(), trackId: 't1', attempt: 1, active: false, startedAt: now - 30 * 60000, finishedAt: now - 20 * 60000, checksDone: 3, startSource: 'automatic', sessionBinding: 'id:demo',
  channels: [{ channelId: 'c0', label: 'Party 1', name: 'Party 1', source: 'session', empty: false }], partialSeen: [], sessionSeen: [1],
  seen: { 'alice-demo': { memberId: 1, memberName: 'Alice', credited: true, channelId: 'c0', channelLabel: 'Party 1', lastSeenAt: now - 21 * 60000 }, 'rook-demo': { memberId: 3, memberName: 'Rook', mercenary: true, credited: false, channelId: 'c0', channelLabel: 'Party 1', lastSeenAt: now - 21 * 60000 } }, ...extra });
const ev = (id, title, vt, extra = {}) => ({ id, title, type: 'Castle Siege', start: iso(-40), createdAt: now - 864e5, rsvps: { 1: 'yes', 2: 'yes' }, attended: vt.reconciliation?.state === 'committed' ? [1] : [], autoAttended: false, attendanceTracked: vt.reconciliation?.state === 'committed' && !vt.incomplete, attendanceUndo: null, parties: [], pin: null, pinEntries: {}, remindersSent: {}, reminderLog: [], loaOverride: [], points: 10, mandatory: true, pinEnabled: false, voiceTracking: vt, ...extra });
const seed = {
  nextId: 100, settings: { attendanceMode: 'voice' },
  members: [{ id: 1, name: 'Alice', role: 'Tank', owner: 'alice-demo', active: true, rank: 'Member' }, { id: 2, name: 'Bram', role: 'DPS', owner: 'bram-demo', active: true, rank: 'Member' }, { id: 3, name: 'Rook', role: 'DPS', owner: 'rook-demo', active: false, mercenary: true, mercFor: 10 }],
  events: [
    ev(10, 'Siege (reconciled)', vtBase({ unrecognizedCount: 2, reconciliation: { state: 'committed', at: now - 20 * 60000, credited: 1, excluded: { privacy: 1, mercenary: 1 } }, track: { trackId: 't1', restarts: 1, restartPending: null, lockout: null, evidence: [], attempts: [], notice: null }, attempt: 2 })),
    ev(11, 'Boss night (pending verification)', vtBase({ reconciliation: { state: 'deferred', since: now - 60000, reason: 'eligibility-unknown', tries: 2 }, track: { trackId: 't2', restarts: 0, restartPending: null, lockout: null, evidence: [1], attempts: [], notice: null } })),
    ev(12, 'Wargames (locked)', vtBase({ checksDone: 1, incomplete: true, finishReason: 'session-changed', reconciliation: { state: 'committed', at: now, credited: 1, excluded: { privacy: 0, mercenary: 0 } }, track: { trackId: 't3', restarts: 1, restartPending: null, lockout: { at: now, reason: 'session-changed' }, evidence: [], attempts: [], notice: { state: 'sent', at: now } } }), { voiceTrackAuto: false }),
  ],
};
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-ui16-'));
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(seed));
  const port = 39000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, PORT: String(port), DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1', SCHEDULER_INTERVAL_MS: '3600000' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('no start')), 8000); proc.stdout.on('data', (d) => { if (String(d).includes('running')) { clearTimeout(t); res(); } }); });
  const base = `http://localhost:${port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-default-apps', '--disable-features=OptimizationHints,MediaRouter'] });
  try {
    for (const [name, viewport] of [['desktop', { width: 1440, height: 1100 }], ['mobile', { width: 390, height: 1400 }]]) {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
      await page.goto(base + '/');
      await page.getByLabel('Display name').fill('Boss');
      await page.getByLabel('Guild passcode').fill('o1');
      await page.getByRole('button', { name: 'Enter' }).click();
      await page.getByText('Sign out').first().waitFor({ state: 'attached', timeout: 10000 });
      for (const id of [10, 11, 12]) {
        await page.goto(`${base}/#/events/${id}`);
        const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
        try { await page.getByText('Officer tools', { exact: true }).first().click({ timeout: 10000 }); } catch (e) { await page.screenshot({ path: '/tmp/ui16-debug.png', fullPage: true }); console.error('page errors:', errors); throw e; }
        const panel = page.locator('[aria-label="Attendance reconciliation"]').first();
        try { await panel.waitFor({ timeout: 8000 }); } catch (e) { await page.screenshot({ path: '/tmp/ui16-debug.png', fullPage: true }); console.error(await page.evaluate(() => document.body.innerText.slice(0, 600))); throw e; }
        const box = page.locator('.panel', { has: panel }).first();
        await box.screenshot({ path: path.join(__dirname, `ui16-${name}-event${id}.png`) });
      }
      if (name === 'desktop') {
        await page.goto(`${base}/#/events/10`);
        await page.locator('[data-act="voicetrack-seen"]').first().click();
        await page.locator('#dlg').waitFor();
        await page.locator('#dlg').screenshot({ path: path.join(__dirname, 'ui16-desktop-who-got-tracked.png') });
      }
      await page.close();
    }
  } finally { await browser.close(); proc.kill(); await new Promise((r) => proc.once('exit', r)); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('screenshots written');
})().catch((e) => { console.error(e); process.exit(1); });
