'use strict';
// Shared helpers for the Ticket Center tests: a passcode-mode server with a persistent data folder (so a test can
// restart it), a strict ZIP reader (CRC and sizes checked) and sample image files. Fictional data only.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

async function startServer({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-tickets-')), env = {} } = {}) {
  let proc, base, logs = '';
  const start = async () => {
    proc = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: '0', DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1', ...env } });
    proc.stderr.on('data', (d) => { logs += d; });
    proc.stdout.on('data', (d) => { logs += d; });
    // r8 item 13: 20 s limit; on a timeout or early exit the child is killed and awaited (helpers/server-start.js).
    const out = await require('./helpers/server-start').waitForServer(proc, { label: 'server (' + logs.slice(-200) + ')' });
    base = 'http://localhost:' + /running on http:\/\/[^:]+:(\d+)/.exec(out)[1];
  };
  const stop = async () => { if (!proc || proc.exitCode !== null) return; await new Promise((r) => { proc.once('exit', r); proc.kill('SIGTERM'); }); };
  await start();
  const s = {
    dir, get base() { return base; }, get logs() { return logs; },
    async call(p, method = 'GET', body, token, headers = {}) {
      const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const buf = Buffer.from(await res.arrayBuffer());
      let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch {}
      return { status: res.status, body: json, buf, headers: res.headers };
    },
    async login(name, code) { const r = await s.call('/api/login', 'POST', { name, passcode: code }); return r.body.token; },
    restart: async () => { await stop(); await start(); },
    stop, close: async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return s;
}

// Strict ZIP reader: walks the central directory, checks local headers, inflates and verifies CRC32 and sizes.
const { crc32 } = require('../tickets-export');
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('no end of central directory');
  const count = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff + cdSize !== eocd) throw new Error('central directory offset/size mismatch');
  const out = new Map();
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central header');
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), loff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    if (buf.readUInt32LE(loff) !== 0x04034b50) throw new Error('bad local header for ' + name);
    const lnlen = buf.readUInt16LE(loff + 26), lxlen = buf.readUInt16LE(loff + 28);
    if (buf.toString('utf8', loff + 30, loff + 30 + lnlen) !== name) throw new Error('local/central name mismatch');
    const data = buf.subarray(loff + 30 + lnlen + lxlen, loff + 30 + lnlen + lxlen + csize);
    const raw = method === 8 ? zlib.inflateRawSync(data) : method === 0 ? Buffer.from(data) : null;
    if (!raw) throw new Error('unsupported method ' + method);
    if (raw.length !== usize || crc32(raw) !== crc) throw new Error('size/CRC mismatch for ' + name);
    if (out.has(name)) throw new Error('duplicate entry ' + name);
    out.set(name, raw);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

// Sample images. PNG with text metadata, JPEG with EXIF (APP1) and a comment.
function png({ w = 4, h = 3, text = 'Author\u0000secret-author token=abcdef123456' } = {}) {
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(t, 'latin1'), d])), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 120);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), ...(text ? [chunk('tEXt', Buffer.from(text, 'latin1'))] : []), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function jpeg() {
  const seg = (m, d) => { const b = Buffer.alloc(4); b[0] = 0xff; b[1] = m; b.writeUInt16BE(d.length + 2, 2); return Buffer.concat([b, d]); };
  const sof = Buffer.from([8, 0, 2, 0, 2, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    seg(0xe1, Buffer.from('Exif\0\0GPS 52.5200N 13.4050E Owner: Real Person', 'latin1')), seg(0xfe, Buffer.from('comment: private', 'latin1')),
    seg(0xdb, Buffer.alloc(65, 1)), seg(0xc0, sof), seg(0xc4, Buffer.alloc(20, 0)), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0xff, 0xd9])]);
}
const b64 = (b) => b.toString('base64');

// In-process Ticket Center (server-tickets.js install() with a minimal router): for the identity-lifecycle hook,
// retention and resilience tests that need a controlled clock and direct access to the hook. Authorization is the
// main router's job and is tested end to end against the real server (tickets-access / tickets-lifecycle).
// people: { key: { name, officer, kicked, inGuild, gone, admin, access } } - mutable; clock: { t } ms - mutable.
// Frozen-interface stubs (ARCHITECTURE-FREEZE-R 3.1-3.4): admin.needAdmin (people[k].admin), retention settings
// (settings: { officerAttribution, unreviewedAttachments }), maintenance.allows (jobs.allowed), accessState (people[k].access).
function inProcess({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-tickets-ip-')), people = {}, clock = { t: Date.UTC(2026, 10, 1, 12) }, erasedAt, retention = {}, login = true,
  settings = {}, jobs = { allowed: true }, erasureLog } = {}) {
  const install = require('../server-tickets');
  const audits = [];
  let routes = [];
  const need = (c, status, msg) => { if (!c) throw Object.assign(new Error(msg), { status }); };
  const make = () => {
    routes = [];
    const route = (method, pattern, handler) => {
      const keys = [];
      routes.push({ method, keys, handler, re: new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$') });
    };
    return install({ route, need, dataDir: dir, version: 'test', audit: (user, action, target, text) => audits.push({ user: user && user.name, action, target, text }),
      officerKeys: () => Object.keys(people).filter((k) => people[k].officer && !people[k].gone), userName: (k) => (people[k] && !people[k].gone ? people[k].name : null),
      loginEnabled: () => login, now: () => new Date(clock.t).toISOString(), erasedAt, retention, erasureLog,
      accessState: (k) => (people[k] && people[k].access) || (people[k] ? 'active' : 'unknown'),
      retentionSettings: { get: (c) => settings[c] ?? 14 },
      maintenance: { allows: (kind) => kind === 'personal-data-job' ? jobs.allowed : true },
      admin: { needAdmin: async (u) => { await null; if (!(people[u.key] && people[u.key].admin)) throw Object.assign(new Error('Administrator only.'), { status: 403 }); } },
      knownNames: () => Object.values(people).map((p) => p && p.name).filter(Boolean),   // r9 item 10: INS-026 name detection
      identity: (k) => { const p = people[k]; if (!login) return null; if (!p || p.gone) return { exists: false, officer: false, names: [] }; return { exists: true, officer: !!p.officer, kicked: !!p.kicked, kickedAt: p.kickedAt || null, inGuild: p.inGuild !== false, names: [p.name] }; } });
  };
  const h = { dir, clock, people, audits, tc: make() };
  h.restart = () => { h.tc = make(); return h.tc; };
  h.settings = settings; h.jobs = jobs;
  // Calls a route as the given user key (officer checks are the main router's job and not repeated here).
  h.call = (method, url, userKey, body = {}) => {
    const u = new URL(url, 'http://x');
    const r = routes.find((x) => x.method === method && x.re.test(u.pathname));
    if (!r) return { status: 404 };
    const m = r.re.exec(u.pathname), params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const p = people[userKey] || { name: userKey };
    const fail = (e) => { if (!e.status) throw e; return { status: e.status, error: e.message }; };
    let out;
    try { out = r.handler({ user: { key: userKey, name: p.name }, body, params, query: Object.fromEntries(u.searchParams) }); }
    catch (e) { return fail(e); }
    // Administrator routes are async (admin.needAdmin): the caller awaits h.call / h.ok for those.
    if (out && typeof out.then === 'function') return out.then((b) => ({ status: 200, body: b }), fail);
    return { status: 200, body: out };
  };
  const okOf = (method, url, r) => { if (r.status !== 200) throw new Error(`${method} ${url} -> ${r.status} ${r.error}`); return r.body; };
  h.ok = (method, url, userKey, body) => { const r = h.call(method, url, userKey, body); return r && typeof r.then === 'function' ? r.then((x) => okOf(method, url, x)) : okOf(method, url, r); };
  h.read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  h.close = () => fs.rmSync(dir, { recursive: true, force: true });
  return h;
}

module.exports = { startServer, readZip, png, jpeg, b64, inProcess };
