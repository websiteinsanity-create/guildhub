'use strict';
// Ticket Center export helpers: text sanitisation for sharing, screenshot metadata removal, ZIP writer and the
// ticket.md / manifest.json builders. Nothing here touches stored tickets - every function works on copies, so
// the original ticket keeps exactly what officers entered.
//
// r9 item 10 (INS-026 Option A): the shareable per-ticket export (the one meant for external AI tools) is now
// buildAiExport below - technical allow-list, detection, blocked on any finding, no attachments, no override.
// The earlier pseudonymizing, redacting export (buildExport) was removed; the redaction RULES are reused as detectors
// (sanitizeText stays for the unit tests of those rules).
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const detector = require('./ai-detector');

// ---------------------------------------------------------------- text sanitisation (export copies only)
// Order matters: whole headers and key material first, then structured tokens, then identifiers.
const RULES = [
  ['private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted private key]'],
  ['authorization / cookie header', /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\b(\s*[:=]\s*)[^\r\n]*/gi, (m, k, sep) => k + sep + '[redacted]'],
  ['bearer / basic credential', /\b(Bearer|Basic|Bot)\s+[A-Za-z0-9\-._~+/]{8,}=*/g, (m, k) => k + ' [redacted]'],
  ['Discord webhook URL', /https?:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[^\s"'<>)]+/gi, '[redacted webhook URL]'],
  ['credentials in URL', /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@"'<>]+:[^\s/@"'<>]+@/gi, (m, s) => s + '[redacted]@'],
  ['secret in URL parameter', /([?&](?:access_token|refresh_token|id_token|token|code|key|api_key|apikey|secret|signature|sig|password|session|state)=)[^&\s#"'<>]+/gi, (m, k) => k + '[redacted]'],
  ['session cookie', /\b(gh_session|connect\.sid|[\w.-]*_session|[\w.-]*sessionid|sid)=(?!\[redacted)[^\s;,"'<>]+/gi, (m, k) => k + '=[redacted]'],
  ['known token format', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:sk|rk|pk)[-_](?:live|test|proj|ant|svcacct)[-_][A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9]{20,}\b|\bglpat-[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{30,}\b|\bAIza[0-9A-Za-z_-]{30,}|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted token]'],
  ['Discord bot token', /\b[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6,7}\.[A-Za-z\d_-]{27,40}\b/g, '[redacted token]'],
  ['JWT / signed token', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?/g, '[redacted token]'],
  ['secret assignment', /\b([\w.-]*(?:token|passwor[dt]|passwd|secret|api[_-]?key|apikey|client[_-]?secret|session[_-]?(?:id|key|token|cookie)|private[_-]?key|credential|passcode|signing[_-]?key)[\w.-]*)(["']?\s*[:=]\s*["']?)(?!\[(?:redacted|email|ip|discord-id))([^\s"',;[]+)/gi, (m, k, sep) => k + sep + '[redacted]'],
  ['long hex / base64 secret', /\b(?=[A-Za-z0-9+/_-]{40,}={0,2}\b)(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted long token]'],
  ['e-mail address', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
  ['IP address', /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, '[ip]'],
  ['Discord user / server ID', /(?<![\w.-])\d{17,20}(?![\w.-])/g, '[discord-id]'],
];

function sanitizeText(input, report) {
  let s = String(input ?? '');
  for (const [name, re, rep] of RULES) {
    s = s.replace(re, (...args) => {
      if (report) report[name] = (report[name] || 0) + 1;
      return typeof rep === 'function' ? rep(...args) : rep;
    });
  }
  return s;
}

// ---------------------------------------------------------------- screenshot metadata removal (export copies only)
const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');
// Rendering-relevant chunks are kept; text, EXIF, time and every unknown ancillary chunk are dropped.
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD']);
function stripPng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG');
  const out = [PNG_SIG];
  let off = 8, removed = 0;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8), end = off + 12 + len;
    if (end > buf.length) throw new Error('truncated PNG');
    if (PNG_KEEP.has(type)) out.push(buf.subarray(off, end)); else removed++;
    off = end;
    if (type === 'IEND') break;
  }
  return { data: Buffer.concat(out), removed };
}
// JPEG: keep JFIF (APP0), Adobe colour transform (APP14) and ICC profile (APP2 "ICC_PROFILE"); drop EXIF/XMP
// (APP1, incl. GPS, camera, owner and thumbnails), every other APPn and comments.
function stripJpeg(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
  const out = [buf.subarray(0, 2)];
  let off = 2, removed = 0;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) throw new Error('corrupt JPEG');
    const marker = buf[off + 1];
    if (marker === 0xd9) { out.push(buf.subarray(off, off + 2)); off += 2; break; }
    if (marker === 0xff) { off++; continue; }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { out.push(buf.subarray(off, off + 2)); off += 2; continue; }
    const len = buf.readUInt16BE(off + 2), end = off + 2 + len;
    if (len < 2 || end > buf.length) throw new Error('truncated JPEG');
    if (marker === 0xda) { out.push(buf.subarray(off)); off = buf.length; break; }   // start of scan: image data to the end
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep = !isApp && marker !== 0xfe ? true
      : marker === 0xe0 || marker === 0xee || (marker === 0xe2 && buf.toString('latin1', off + 4, off + 15) === 'ICC_PROFILE');
    if (keep) out.push(buf.subarray(off, end)); else removed++;
    off = end;
  }
  return { data: Buffer.concat(out), removed };
}
const stripImage = (buf, ext) => (ext === 'png' ? stripPng(buf) : stripJpeg(buf));

// ---------------------------------------------------------------- ZIP writer (stored / deflated, UTF-8 names)
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function dosTime(d) {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
function zip(entries, when = new Date()) {
  const local = [], central = [];
  let offset = 0;
  const { time, date } = dosTime(when);
  for (const { name, data, compress } of entries) {
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(name) || name.split('/').some((p) => p === '..' || p === '.')) throw new Error('unsafe ZIP entry name');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const packed = compress ? zlib.deflateRawSync(raw, { level: 6 }) : raw;
    const method = compress ? 8 : 0, crc = crc32(raw), n = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(packed.length, 18);
    lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(n.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x031e, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(packed.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    local.push(lh, n, packed); central.push(ch, n);
    offset += 30 + n.length + packed.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  if (offset > 0xffffffff || entries.length > 0xffff) throw new Error('archive too large');
  return Buffer.concat([...local, cd, end]);
}

// ---------------------------------------------------------------- export package
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const fence = (text) => { const longest = Math.max(2, ...(String(text).match(/`+/g) || []).map((x) => x.length)); return '`'.repeat(longest + 1); };
const block = (text) => { const f = fence(text); return f + 'text\n' + text + '\n' + f; };
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const iso = (s) => (s ? new Date(s).toISOString().replace('.000Z', 'Z') : '');

// ---------------------------------------------------------------- INS-026 Option A: external AI export
// Owner decision (2026-11-27, INS-026 Option A): external AI processing only for FULLY ANONYMIZED TECHNICAL content.
// Pseudonymization is insufficient; personal identifiers, identifiable attachments, credentials, API keys and tokens are
// never included. If sufficient anonymization cannot be ensured, the export is BLOCKED - there is no override by preview
// or manual confirmation. Therefore this export
//  - carries an allow-list of technical fields only (no people: no reporter, assignee, note/history authors; no internal
//    notes, comments or history; no timestamps except the export date);
//  - never includes attachments (screenshots and logs cannot be proven non-identifying here: default excluded);
//  - DETECTS instead of redacting: if any allow-listed field still matches an identifier or secret detector (Discord
//    IDs/snowflakes, names of known users and characters, e-mail, IP, URLs with query/fragment/credentials, webhooks,
//    key/token/credential patterns) or holds text withheld for privacy review, nothing is produced and the reasons
//    (field + kind, never the matched value) are returned.
const AI_TEXT_FIELDS = ['title', 'module', 'guildhubVersion', 'shotcallerVersion', 'description', 'steps', 'expected', 'actual', 'diagnostics'];
const AI_ENUM_FIELDS = ['type', 'status', 'priority', 'project', 'environment'];
const once = (re) => new RegExp(re.source, re.flags.replace('g', ''));
const AI_DETECTORS = [
  ...RULES.filter(([name]) => name !== 'Discord user / server ID').map(([name, re]) => [name, once(re)]),
  ['Discord ID / snowflake', /(?<![\w.-])\d{15,25}(?![\w.-])/],
  ['IPv6 address', /(?<![\w:.])(?:(?:[0-9a-f]{1,4}:){5,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:)*[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}:)*[0-9a-f]{1,4})(?![\w:])/i],   // full form, or compressed with '::' (times like 12:30:45 do not match)
  ['URL with query, fragment or credentials', /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*[?#@][^\s"'<>]*/i],
  ['Discord mention', /<[@#][!&]?\w+>/],
  ['secret-like keyword', /\b(?:password|passwd|passcode|secret|token|api[_-]?key|private[_-]?key|credential)s?\b\s*[:=]/i],
];
const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function nameDetectors(names) {
  const seen = new Set(), out = [];
  for (const raw of names || []) {
    const n = typeof raw === 'string' ? raw.trim() : '';
    if (n.length < 2 || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase());
    out.push(new RegExp('(?<![\\p{L}\\p{N}_])' + escRe(n) + '(?![\\p{L}\\p{N}_])', 'iu'));
  }
  return out;
}
// r10 item 3: the free-text allow-list is capped per field (an over-long field cannot be verified and blocks), and every
// field - enumerations included - additionally passes the fail-closed detector (ai-detector.js: NFKC, invisible and
// non-ASCII residue, separated/glued/encoded digits, decoded base64/hex, folded name tokens as substrings, handles,
// obfuscated e-mail/IP, phone, URL/domain, user paths, keywords with values, high-entropy tokens, unknown personal names).
const AI_FIELD_MAX = { title: 160, module: 120, guildhubVersion: 60, shotcallerVersion: 60, description: 4000, steps: 4000, expected: 2000, actual: 2000, diagnostics: 8000 };
function aiExportCheck(t, { names = [], withheldMarker = null } = {}) {
  const reasons = [];
  const all = [...names, ...[t.createdBy, t.assignee, ...(t.comments || []).map((c) => c.author), ...(t.history || []).map((h) => h.author), ...(t.attachments || []).map((a) => a.by)]
    .filter((p) => p && !p.anonymized && !p.system).flatMap((p) => [p.name, p.username])];
  const nameRes = nameDetectors(all);
  const tokens = detector.nameTokens(all);
  const add = (field, kind) => { if (!reasons.some((r) => r.field === field && r.kind === kind)) reasons.push({ field, kind }); };
  for (const f of AI_TEXT_FIELDS) {
    const v = String(t[f] ?? '');
    if (!v) continue;
    if (withheldMarker && v.includes(withheldMarker)) { add(f, 'free text awaiting privacy review'); continue; }
    for (const [kind, re] of AI_DETECTORS) if (re.test(v)) add(f, kind);
    if (nameRes.some((re) => re.test(v))) add(f, 'name of a known person or character');
    for (const kind of detector.detect(v, { tokens, maxLength: AI_FIELD_MAX[f] || 2000 })) add(f, kind);
  }
  for (const f of AI_ENUM_FIELDS) { const v = String(t[f] ?? ''); if (v) for (const kind of detector.detect(v, { tokens, maxLength: 60 })) add(f, kind); }
  return reasons;
}
function buildAiExport(t, { names = [], version, now = new Date(), withheldMarker = null } = {}) {
  const reasons = aiExportCheck(t, { names, withheldMarker });
  const excluded = { attachments: (t.attachments || []).length, internalNotes: (t.comments || []).length + (t.notes ? 1 : 0), historyEntries: (t.history || []).length, people: true };
  const filename = t.id + '.zip';
  if (reasons.length) return { blocked: true, reasons, excluded, filename };
  const tech = {};
  for (const f of AI_ENUM_FIELDS) tech[f] = String(t[f] ?? '');
  for (const f of AI_TEXT_FIELDS) tech[f] = String(t[f] ?? '');
  const steps = tech.steps.split(/\r?\n/).map((x) => x.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
  const notice = 'TECHNICAL CONTENT ONLY (INS-026 Option A): allow-listed technical fields that passed identifier and secret detection. ' +
    'People, internal notes, history, timestamps and attachments are never included.';
  const md = [
    `# ${t.id} — ${tech.title}`, '', '> ' + notice, '',
    '| Field | Value |', '|---|---|',
    ...[['Type', tech.type], ['Status', tech.status], ['Priority', tech.priority], ['Project / category', tech.project], ['Environment', tech.environment],
      ['GuildHub version', tech.guildhubVersion], ['Shotcaller version', tech.shotcallerVersion || '—'], ['Affected area', tech.module || '—'], ['Exported', iso(now)]].map(([k, v]) => `| ${k} | ${cell(v)} |`),
    '', '## Description', '', tech.description, '',
    '## Steps to reproduce', '', steps.length ? steps.map((x, i) => `${i + 1}. ${x}`).join('\n') : '_Not provided._', '',
    '## Expected behavior', '', tech.expected || '_Not provided._', '',
    '## Actual behavior', '', tech.actual || '_Not provided._', '',
    '## Technical details', '', tech.diagnostics ? block(tech.diagnostics) : '_No diagnostics provided._', '',
    '## Not included', '', `Attachments: ${excluded.attachments}. Internal notes: ${excluded.internalNotes}. History entries: ${excluded.historyEntries}. People: none.`, '',
  ].join('\n');
  const manifest = {
    format: 'guildhub-ticket-export', formatVersion: 2, policy: 'INS-026 option A', exported: iso(now), guildhubVersion: version,
    ticket: { id: t.id, ...tech, stepsToReproduce: steps },
    excluded,
    files: [{ path: 'ticket.md', bytes: Buffer.byteLength(md), sha256: sha256(Buffer.from(md)) }],
    anonymization: { method: 'allow-list + detection, blocked on any finding', pseudonymization: false, attachmentsIncluded: false, overridable: false, notice },
  };
  const dir = t.id + '/';
  const entries = [{ name: dir + 'ticket.md', data: md, compress: true }, { name: dir + 'manifest.json', data: JSON.stringify(manifest, null, 2) + '\n', compress: true }];
  return { blocked: false, reasons: [], excluded, filename, zip: zip(entries, now) };
}

// ---------------------------------------------------------------- PNG codec for privacy redaction (Decision 17)
// The administrator blacks out rectangles in the browser (canvas) and uploads the result as PNG. The server decodes it
// completely (no trust in the client's encoder or metadata), checks size and blackout, and re-encodes a fresh PNG that
// contains only IHDR, IDAT and IEND. 8-bit, non-interlaced grey/grey+alpha/RGB/RGBA only (what browsers produce).
const MAX_REDACT_PIXELS = 16 * 1024 * 1024;
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 45 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, depth = 0, ct = -1, interlace = 0, end = false;
  const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (off + 12 + len > buf.length) throw new Error('truncated PNG');
    if (crc32(buf.subarray(off + 4, off + 8 + len)) !== buf.readUInt32BE(off + 8 + len)) throw new Error('PNG checksum mismatch');
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ct = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') { end = true; break; }
    off += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  if (!end || !w || !h || depth !== 8 || !ch || interlace !== 0) throw new Error('unsupported PNG (8-bit, non-interlaced grey/RGB/RGBA only)');
  if (w * h > MAX_REDACT_PIXELS) throw new Error('image too large to redact');
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (w * ch + 1) * h + 1 });
  const stride = w * ch;
  if (raw.length !== (stride + 1) * h) throw new Error('PNG data length mismatch');
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[dst + x - ch] : 0, b = y ? px[dst - stride + x] : 0, c = y && x >= ch ? px[dst - stride + x - ch] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (f !== 0) throw new Error('bad PNG filter');
      px[dst + x] = v & 255;
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0, j = 0; i < w * h; i++, j += ch) {
    const o = i * 4;
    if (ch === 1 || ch === 2) { rgba[o] = rgba[o + 1] = rgba[o + 2] = px[j]; rgba[o + 3] = ch === 2 ? px[j + 1] : 255; }
    else { rgba[o] = px[j]; rgba[o + 1] = px[j + 1]; rgba[o + 2] = px[j + 2]; rgba[o + 3] = ch === 4 ? px[j + 3] : 255; }
  }
  return { w, h, rgba };
}
function encodePng(w, h, rgba) {
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); b.write(type, 4, 'latin1'); data.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { AI_FIELD_MAX, sanitizeText, stripPng, stripJpeg, stripImage, zip, crc32, buildAiExport, aiExportCheck, AI_TEXT_FIELDS, RULES, decodePng, encodePng, MAX_REDACT_PIXELS };
