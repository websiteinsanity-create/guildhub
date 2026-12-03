'use strict';
// C03/C04 browser evidence (A03): every request the real app makes in Chromium is recorded. Nothing leaves the machine:
// every non-same-origin request is recorded and aborted, except the YouTube IFrame API, which (only when the page asks for
// it) is answered with a local stub so the player lifecycle (create/destroy) can be observed. Fictional people and IDs,
// fake Discord, no network. Screenshots and request logs go to $C0304_EVIDENCE (default ../evidence/c03-c04).
// Run: NODE_PATH=$(npm root -g) CHROME_PATH=/usr/bin/google-chrome node --test test/c03-c04-privacy-browser.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* skipped below */ }
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const SKIP = !chromium || !fs.existsSync(CHROME) ? 'Playwright or Chromium not available' : false;
const OUT = process.env.C0304_EVIDENCE || path.join(__dirname, '..', 'evidence', 'c03-c04');

const GUILD = '111111111111111111', ROLE = '900000000000000001';
const U = { OFF: '420000000000000001', MEM: '420000000000000002', PEER: '420000000000000003', APP: '420000000000000004' };
const http = require('node:http');
const HASH = { [U.OFF]: 'a'.repeat(32), [U.MEM]: 'b'.repeat(32), [U.PEER]: 'c'.repeat(32), [U.APP]: 'd'.repeat(32) };
// Local fake Discord CDN (C04): a small synthetic PNG per avatar; counts what the SERVER fetched.
let cdn; const cdnHits = [];
const zlib = require('node:zlib');
function avatarPng(rgb) {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const w = 64, h = 64, ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const VIDEO = 'Zz9TestVid0';                        // fictional 11-character video id
const YT = /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|ggpht\.com)$/i;
const GFONTS = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com)$/i;
const DISCORD_CDN = /(^|\.)(cdn\.discordapp\.com|media\.discordapp\.net|cdn\.discord\.com)$/i;
let G, browser, VOD;
const C = {};
const ok = async (method, p, cookie, body) => { const r = await G.api(method, p, { cookie, body }); assert.ok(r.status === 200, `${method} ${p} -> ${r.status} ${r.text}`); return r.json; };

// Local stand-in for the IFrame API: a player that creates the (aborted) privacy-enhanced embed iframe and can be destroyed.
const YT_STUB = `window.YT={Player:function(id,o){var el=document.getElementById(id),f=document.createElement('iframe');
f.src=(o.host||'https://www.youtube.com')+'/embed/'+o.videoId+'?enablejsapi=1';f.setAttribute('data-stub','1');el.replaceWith(f);
this.getIframe=function(){return f};this.destroy=function(){f.remove()};this.seekTo=function(){};this.playVideo=function(){};this.pauseVideo=function(){};
this.getCurrentTime=function(){return 0};this.addEventListener=function(){};this.removeEventListener=function(){};
setTimeout(function(){o.events&&o.events.onReady&&o.events.onReady()},0)}};if(window.onYouTubeIframeAPIReady)window.onYouTubeIframeAPIReady();`;

before(async () => {
  if (SKIP) return;
  const joinedAt = new Date(Date.now() - 30 * 864e5).toISOString();
  cdn = http.createServer((req, res) => { cdnHits.push(req.url); res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(avatarPng(/\/avatars\/4200+1\//.test(req.url) ? [200, 120, 60] : [70, 140, 200])); });
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [
      { id: 10, owner: U.MEM, name: 'Mirel', role: 'DPS', rank: 'Member', active: true, joinedAt, builds: [] },
      { id: 11, owner: U.PEER, name: 'Pell', role: 'Tank', rank: 'Member', active: true, joinedAt, builds: [] },
      { id: 12, owner: U.OFF, name: 'Orla', role: 'Healer', rank: 'Officer', active: true, joinedAt, builds: [] }],
    events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], applications: { enabled: true }, branding: {} } },
    secret: 'c0304-browser-secret-not-real', guild: GUILD, env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_CDN_BASE: `http://127.0.0.1:${cdn.address().port}` } });
  G.fake.state.avatars = { ...HASH };
  C.OFF = await G.login(U.OFF, [ROLE]); C.MEM = await G.login(U.MEM, []); C.PEER = await G.login(U.PEER, []);
  C.APP = await G.login(U.APP, [], { inGuild: false });
  await ok('POST', '/api/applications', C.APP, { characterName: 'Arin', role: 'DPS', primaryWeapon: 'Greatsword', secondaryWeapon: 'Daggers', gearScore: 3000, level: 50, about: 'Fictional applicant for the avatar check.' });
  VOD = (await ok('POST', '/api/vods', C.MEM, { url: `https://www.youtube.com/watch?v=${VIDEO}`, type: 'Testing', recordedDate: '2026-11-20', note: 'Flank practice' })).id;
  await ok('POST', `/api/vods/${VOD}/markers`, C.OFF, { timestamp: 5, note: 'Watch the left flank here', strokes: [{ color: '#e2685c', points: [[0.1, 0.1], [0.5, 0.5]] }] });
  browser = await chromium.launch({ executablePath: CHROME });
  fs.mkdirSync(OUT, { recursive: true });
});
after(async () => { if (browser) await browser.close(); if (G) await G.close(); if (cdn) cdn.close(); });

// One browser context = one browser session. Records every request (all frames); answers external ones locally.
async function session(cookie, viewport = { width: 1440, height: 900 }, { holdApi } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await ctx.addCookies([{ name: 'gh_session', value: cookie.split('=').slice(1).join('='), url: G.base }]);
  const reqs = [];
  ctx.on('request', (r) => reqs.push({ url: r.url(), type: r.resourceType(), at: Date.now() }));
  await ctx.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.origin === new URL(G.base).origin) return route.continue();
    if (u.hostname === 'www.youtube.com' && u.pathname === '/iframe_api') {
      if (holdApi) await holdApi.wait;
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: YT_STUB });
    }
    return route.abort('blockedbyclient');
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, reqs, errors };
}
const external = (reqs, since = 0) => reqs.filter((r) => r.at >= since && new URL(r.url).origin !== new URL(G.base).origin);
// C03 scope: YouTube/Google video resources and Google Fonts (Discord avatars are C04, asserted separately below).
const c03 = (reqs, since = 0) => external(reqs, since).filter((r) => YT.test(hostOf(r.url)) || GFONTS.test(hostOf(r.url)) || /google/i.test(hostOf(r.url)));
const hostOf = (u) => new URL(u).hostname;
const settle = (page) => page.waitForLoadState('networkidle').catch(() => {});
async function go(page, hash) { await page.goto(G.base + '/' + hash); await page.waitForSelector('#main > *'); await settle(page); }
function save(name, reqs) { fs.writeFileSync(path.join(OUT, name), JSON.stringify(reqs.map((r) => ({ ...r, url: r.url.replace(G.base, '<same-origin>') })), null, 1)); }

test('C03 before consent: no YouTube, Google Fonts or other external request on any route; local placeholder and coaching tools work', { skip: SKIP }, async () => {
  for (const [label, viewport] of [['desktop-1440', { width: 1440, height: 900 }], ['mobile-390', { width: 390, height: 844 }]]) {
    const { ctx, page, reqs, errors } = await session(C.MEM, viewport);
    try {
      for (const hash of ['#/dashboard', '#/vods', `#/vods/${VOD}`, '#/profile', '#/leave', '#/warnings']) await go(page, hash);
      await go(page, `#/vods/${VOD}`);
      await page.waitForSelector('.vod-yt-consent [data-act="yt-consent-grant"]');
      assert.equal(await page.isVisible('#vod-yt-revoke'), false, 'no withdrawal control while nothing was allowed');
      assert.equal(await page.$('iframe'), null, 'no player iframe before consent');
      assert.equal(await page.$('img[src*="ytimg"]'), null);
      // the coaching point can still be opened: its drawing is shown over the placeholder
      await page.click('[data-act="vod-marker-jump"]');
      await page.waitForSelector('[data-marker-row].active');
      await page.screenshot({ path: path.join(OUT, `c03-placeholder-detail-${label}.png`), fullPage: false });
      await go(page, '#/vods');
      await page.screenshot({ path: path.join(OUT, `c03-placeholder-list-${label}.png`), fullPage: false });
      save(`requests-before-consent-${label}.json`, reqs);
      assert.deepEqual(c03(reqs).map((r) => r.url), [], 'zero YouTube/Google/Google Fonts requests before consent');
      const fonts = reqs.filter((r) => r.type === 'font');
      assert.ok(fonts.length >= 1 && fonts.every((r) => r.url.startsWith(G.base + '/fonts/')), 'fonts load from this server only');
      // document.fonts.check() is vacuously true for undeclared families, so require that the original faces actually load
      assert.deepEqual(await page.evaluate(async () => { await document.fonts.ready; const m = await document.fonts.load('16px Marcellus'); const s = await document.fonts.load('16px "Source Sans 3"'); const i = await document.fonts.load('italic 16px "Source Sans 3"'); return [m.length > 0, s.length > 0, i.length > 0]; }), [true, true, true], 'Marcellus and Source Sans 3 (regular + italic) load from this server');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('C03 decline, then consent: only the needed YouTube resources; withdrawal from another page stops everything; reload keeps the documented session semantics', { skip: SKIP }, async () => {
  const { ctx, page, reqs, errors } = await session(C.MEM);
  try {
    await go(page, `#/vods/${VOD}`);
    await page.click('[data-act="yt-consent-decline"]');
    await page.waitForSelector('.vod-yt-consent [data-act="yt-consent-grant"]');
    assert.match(await page.textContent('.vod-yt-consent'), /not loaded/);
    await settle(page);
    assert.deepEqual(c03(reqs).map((r) => r.url), [], 'declining loads nothing');
    // a coaching point can still be written without the video
    await page.click('[data-act="vod-compose"]');
    await page.fill('#vm-note', 'Draft kept across consent changes');
    // consent
    const t0 = Date.now();
    await page.click('[data-act="yt-consent-grant"]');
    await page.waitForSelector('.vod-video-area iframe[data-stub]');
    assert.equal(await page.isVisible('#vod-yt-revoke'), true, 'withdrawal control in the VOD area');
    assert.equal(await page.inputValue('#vm-note'), 'Draft kept across consent changes', 'unsaved note survives');
    await go(page, '#/vods');
    await page.waitForSelector('img[src*="ytimg"]');
    await settle(page);
    const after = c03(reqs, t0);
    save('requests-after-consent.json', after);
    const allowed = (u) => (hostOf(u) === 'www.youtube.com' && new URL(u).pathname === '/iframe_api')
      || (hostOf(u) === 'www.youtube-nocookie.com' && new URL(u).pathname === `/embed/${VIDEO}`)
      || (hostOf(u) === 'i.ytimg.com' && new URL(u).pathname === `/vi/${VIDEO}/hqdefault.jpg`);
    assert.ok(after.length >= 3, 'API script, privacy-enhanced embed and thumbnail were requested');
    assert.deepEqual(after.filter((r) => !allowed(r.url)).map((r) => r.url), [], 'only the needed YouTube resources after consent');
    // reload in the same browser session: consent is per browser session + sign-in, so it holds
    await page.reload(); await page.waitForSelector('img[src*="ytimg"]');
    // withdraw from another page (navigation account menu)
    await go(page, '#/dashboard');
    await page.click('#nav-profile-links [data-act="yt-consent-revoke"]');
    await page.waitForFunction(() => !document.querySelector('#nav-profile-links [data-act="yt-consent-revoke"]'));
    const t1 = Date.now();
    for (const hash of ['#/vods', `#/vods/${VOD}`, '#/dashboard', `#/vods/${VOD}`]) await go(page, hash);
    await page.reload(); await page.waitForSelector('.vod-yt-consent'); await settle(page);
    save('requests-after-withdrawal.json', external(reqs, t1));
    assert.deepEqual(c03(reqs, t1).map((r) => r.url), [], 'no YouTube request after withdrawal: navigation, rerender, reload');
    assert.equal(await page.$('iframe'), null);
    assert.equal((await ok('GET', '/api/state', `${C.MEM}; ${(await ctx.cookies()).filter((c) => c.name === 'gh_ytc').map((c) => 'gh_ytc=' + c.value).join('')}`)).user.youtubeConsent, false);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('C03 withdrawal inside the VOD area during playback and while the API is still loading: player destroyed, late loader ignored', { skip: SKIP }, async () => {
  // during playback
  {
    const { ctx, page, reqs, errors } = await session(C.MEM);
    try {
      await go(page, `#/vods/${VOD}`);
      await page.click('[data-act="yt-consent-grant"]');
      await page.waitForSelector('.vod-video-area iframe[data-stub]');
      await page.click('#vod-yt-revoke');
      await page.waitForSelector('.vod-yt-consent');
      const t1 = Date.now();
      assert.equal(await page.$('iframe'), null, 'player iframe destroyed');
      assert.equal(await page.evaluate(() => !!(window.YT && window.YT.Player)), false, 'API globals cleared');
      assert.equal(await page.$('script[src*="youtube"]'), null, 'API script element removed');
      await page.click('[data-act="vod-marker-jump"]');
      await settle(page);
      assert.deepEqual(c03(reqs, t1).map((r) => r.url), []);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  // while loading: the API answer is held until after the withdrawal
  {
    let release; const holdApi = { wait: new Promise((r) => { release = r; }) };
    const { ctx, page, reqs, errors } = await session(C.MEM, undefined, { holdApi });
    try {
      await go(page, `#/vods/${VOD}`);
      await page.click('[data-act="yt-consent-grant"]');
      await page.waitForFunction(() => !!document.querySelector('script[src*="youtube.com/iframe_api"]'));
      await page.click('#vod-yt-revoke');
      await page.waitForSelector('.vod-yt-consent');
      const t1 = Date.now();
      release();
      await page.waitForTimeout(500); await settle(page);
      assert.equal(await page.$('iframe'), null, 'the late API answer did not create a player');
      assert.deepEqual(external(reqs, t1).filter((r) => /youtube-nocookie|ytimg/.test(r.url)).map((r) => r.url), [], 'no embed/thumbnail after withdrawal');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('C03 a new browser session, a new sign-in and another account start without consent', { skip: SKIP }, async () => {
  const a = await session(C.MEM);
  let ytc;
  try {
    await go(a.page, `#/vods/${VOD}`);
    await a.page.click('[data-act="yt-consent-grant"]');
    await a.page.waitForSelector('.vod-video-area iframe[data-stub]');
    ytc = (await a.ctx.cookies()).find((c) => c.name === 'gh_ytc');
    assert.ok(ytc && ytc.expires === -1, 'session cookie (no expiry)');
  } finally { await a.ctx.close(); }
  // same sign-in in a NEW browser session (session cookies are gone): no consent
  for (const [label, cookie, extra] of [['new browser session', C.MEM, []], ['new sign-in, old consent cookie kept', await G.login(U.MEM, []), [ytc]], ['other account, old consent cookie kept', C.PEER, [ytc]]]) {
    const b = await session(cookie);
    try {
      if (extra.length) await b.ctx.addCookies(extra.map((c) => ({ name: c.name, value: c.value, url: G.base })));
      await go(b.page, `#/vods/${VOD}`);
      if (label.startsWith('other')) { await b.page.waitForSelector('#main'); }
      else await b.page.waitForSelector('.vod-yt-consent', { timeout: 5000 });
      await go(b.page, '#/vods');
      assert.deepEqual(external(b.reqs).filter((r) => YT.test(hostOf(r.url))).map((r) => r.url), [], label);
      assert.equal(await b.page.$('iframe'), null, label);
    } finally { await b.ctx.close(); }
  }
});

// ------------------------------------------------------------------------------------------------ C04 avatars
const AVATAR_ROUTES = { MEM: ['#/dashboard', '#/profile', '#/vods', `#/vods/{VOD}`, '#/leave', '#/warnings'], OFF: ['#/dashboard', '#/profile', '#/approvals', '#/member', '#/warnings', '#/leave'] };
test('C04 avatars: member and officer routes make zero Discord CDN (and zero external) requests; avatars are same-origin images', { skip: SKIP }, async () => {
  for (const who of ['MEM', 'OFF']) {
    for (const [label, viewport] of [['desktop-1440', { width: 1440, height: 900 }], ['mobile-390', { width: 390, height: 844 }]]) {
      const { ctx, page, reqs, errors } = await session(C[who], viewport);
      try {
        for (const hash of AVATAR_ROUTES[who]) {
          await go(page, hash.replace('{VOD}', VOD));
          if (hash === '#/approvals') await page.waitForSelector('.leader-identity img.avatar');
        }
        await go(page, '#/profile');
        const imgs = await page.$$eval('img.avatar', (els) => els.map((e) => ({ src: e.getAttribute('src'), ok: e.complete && e.naturalWidth > 0 })));
        assert.ok(imgs.length >= 1, 'avatars are shown');
        for (const i of imgs) { assert.match(i.src, /^\/api\/avatars\/\d{15,25}\?v=(a_)?[0-9a-f]{32}$/); assert.ok(i.ok, i.src); }
        if (who === 'MEM' && label === 'desktop-1440') await page.screenshot({ path: path.join(OUT, 'c04-same-origin-avatar-profile-desktop-1440.png') });
        if (who === 'OFF') { await go(page, '#/approvals'); await page.waitForSelector('.leader-identity img.avatar'); await page.screenshot({ path: path.join(OUT, `c04-same-origin-avatar-approvals-${label}.png`) }); }
        save(`requests-avatars-${who.toLowerCase()}-${label}.json`, reqs);
        assert.deepEqual(external(reqs).filter((r) => DISCORD_CDN.test(hostOf(r.url))).map((r) => r.url), [], 'no direct Discord CDN request');
        assert.deepEqual(external(reqs).map((r) => r.url), [], 'no external request at all (fonts, video, avatars) before consent');
        assert.ok(reqs.some((r) => r.url.startsWith(G.base + '/api/avatars/')), 'avatars came from this server');
        assert.deepEqual(errors, []);
      } finally { await ctx.close(); }
    }
  }
});

test('C04 avatars: a denied or failed avatar becomes the local initials fallback, still without any external request', { skip: SKIP }, async () => {
  const { ctx, page, reqs, errors } = await session(C.MEM);
  try {
    await page.route('**/api/avatars/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found."}' }));
    await go(page, '#/profile');
    await page.waitForSelector('.avatar-fallback');
    assert.equal(await page.$('img.avatar'), null, 'no broken image left');
    assert.match(await page.textContent('.profile-head .avatar-fallback'), /^[A-Z0-9]{1,2}$/);
    await page.screenshot({ path: path.join(OUT, 'c04-local-fallback-profile-desktop-1440.png') });
    assert.deepEqual(external(reqs).map((r) => r.url), []);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ------------------------------------------------------------------------------------------------ C05 UI (minimal, existing components)
test('C05 UI: LOA reason guidance and reason-only actions; the kick review dialog shows the evidence and needs a basis and confirmation', { skip: SKIP }, async () => {
  const l = await ok('POST', '/api/leaves', C.MEM, { from: new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10), to: new Date(Date.now() + 11 * 864e5).toISOString().slice(0, 10), reason: 'Synthetic trip' });
  await ok('POST', '/api/warnings', C.OFF, { ownerKey: U.PEER, reason: 'Synthetic warning for the review dialog' });
  for (const [label, viewport] of [['desktop-1440', { width: 1440, height: 900 }], ['mobile-390', { width: 390, height: 844 }]]) {
    const m = await session(C.MEM, viewport);
    try {
      await go(m.page, '#/leave');
      assert.match(await m.page.textContent('#lv-r-hint'), /Do not enter medical information/);
      assert.ok(await m.page.$(`[data-act="leave-reason-remove"][data-id="${l.id}"]`) && await m.page.$(`[data-act="leave-reason-restrict"][data-id="${l.id}"]`));
      await m.page.screenshot({ path: path.join(OUT, `c05-leave-guidance-${label}.png`) });
      assert.deepEqual(m.errors, []);
    } finally { await m.ctx.close(); }
    const o = await session(C.OFF, viewport);
    try {
      await go(o.page, '#/member');
      await o.page.evaluate(([owner]) => { const b = document.createElement('button'); b.dataset.act = 'member-kick'; b.dataset.owner = owner; b.dataset.name = 'Pell'; b.id = 'kick-probe'; document.body.appendChild(b); }, [U.PEER]);
      await o.page.click('#kick-probe');
      await o.page.waitForSelector('form[data-form="kick-review"]');
      const text = await o.page.textContent('form[data-form="kick-review"]');
      assert.match(text, /Warnings that count \(1/); assert.match(text, /not final yet/); assert.match(text, /Nothing in GuildHub excludes a player automatically/);
      // O18 (owner decision 2026-11-30): the dialog keeps basis + confirmation but offers no free-text reason any more.
      assert.equal(await o.page.$('form[data-form="kick-review"] [name="reason"]'), null, 'no free-text reason field');
      assert.ok(await o.page.$('form[data-form="kick-review"] [name="basis"]') && await o.page.$('form[data-form="kick-review"] [name="reviewed"]'));
      await o.page.screenshot({ path: path.join(OUT, `c05-kick-review-${label}.png`) });
      await o.page.click('form[data-form="kick-review"] .btn.danger');            // without basis/confirmation: blocked by the form
      assert.ok(await o.page.$('form[data-form="kick-review"]'), 'nothing happens without a basis and the confirmation');
      await o.page.click('[data-act="dlg-close"]');                               // decide later
      assert.equal((await ok('GET', `/api/admin/kick-review/${U.PEER}`, C.OFF)).kicked, false);
      assert.deepEqual(external(o.reqs).map((r) => r.url), []);
      assert.deepEqual(o.errors, []);
    } finally { await o.ctx.close(); }
  }
});
