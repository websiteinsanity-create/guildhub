'use strict';
// Remediation r10 item 3 (INS-026 Option A, O9, O11): fail-closed detector for text that may leave GuildHub towards an
// external AI service (the per-ticket AI export and the SupportAI technical views).
//
// Principle (O11): a safe false positive is preferred to a leak. The detector does not try to prove that text is
// personal; it blocks whatever it cannot show to be plain technical text:
//   1. invisible / format characters (\p{Cf}, zero-width, soft hyphen, ...) and control characters are residue;
//   2. the text is NFKC-normalized (fullwidth digits/letters/@ fold to ASCII) with invisible characters removed, and any
//      remaining NON-ASCII letter, digit or mark is residue (confusables such as Cyrillic "а", umlaut names "Müller");
//   3. identifier patterns on the normalized text: digit runs of 6+ (also glued to letters), digit groups split by
//      separators (8+ digits in total; strict ISO dates/times are allowed, at most 3), Discord mentions, handles
//      (@name, name#1234), e-mail (also "[at]"/"(dot)" obfuscation), IPv4/IPv6 (also "[.]"/" dot " obfuscation),
//      phone numbers, every URL and domain name, paths into user home directories;
//   4. secrets: the ticket redaction rules (headers, bearer/basic/bot tokens, JWTs, private keys, key=value, token
//      formats), keywords (password, passwort, token, secret, key, pin, cookie, credential, ...) followed by a value
//      (with or without "=" / ":" / "is"), hex runs, opaque mixed tokens, high-entropy tokens; base64/base64url tokens
//      are decoded and the decoded text is checked again;
//   5. names: every known name (users, usernames, display names, Discord handles, characters, guest coaches,
//      applicants, ticket participants) is split into tokens of 3+ characters; text and tokens are case-, leet- and
//      confusable-folded with every separator removed, and a token found anywhere (also as a substring) is residue;
//   6. names of people without an account: two capitalised words, neither in the technical vocabulary below, or a
//      capitalised unknown word in a reporting context ("X said", "by X", "user X");
//   7. a length cap per field (an over-long field cannot be verified and is refused).
// Findings are kinds only - never the matched value.

// Invisible / format code points (besides \p{Cf}): soft hyphen, combining grapheme joiner, Hangul fillers, Khmer/Mongolian
// vowel/variation selectors, zero-width and bidi controls, line/paragraph separators, word joiners, BOM.
const INVISIBLE_CODES = [[0xAD], [0x34F], [0x61C], [0x115F, 0x1160], [0x17B4, 0x17B5], [0x180B, 0x180F], [0x200B, 0x200F], [0x2028, 0x202F], [0x205F, 0x206F], [0x3164], [0xFE00, 0xFE0F], [0xFEFF], [0xFFA0]];
const esc = (n) => String.fromCharCode(92) + 'u{' + n.toString(16) + '}';
const INVISIBLE = new RegExp('[' + String.fromCharCode(92) + 'p{Cf}' + INVISIBLE_CODES.map(([a, b]) => (b ? esc(a) + '-' + esc(b) : esc(a))).join('') + ']', 'u');
const INVISIBLE_G = new RegExp(INVISIBLE.source, 'gu');
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const NON_ASCII_WORD = /[\p{L}\p{N}\p{M}](?<![\x00-\x7F])/u;

// Confusable letters (Cyrillic, Greek, Latin extensions) folded to their ASCII look-alikes for name matching.
const CONFUSABLE = {
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ї': 'i', 'ј': 'j', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'һ': 'h', 'ӏ': 'l', 'ɡ': 'g',
  'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w', 'ϲ': 'c', 'ϳ': 'j',
  'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'þ': 'th',
};
const LEET = { '0': 'o', '1': 'i', '2': 'z', '3': 'e', '4': 'a', '5': 's', '6': 'g', '7': 't', '8': 'b', '9': 'g', '@': 'a', '$': 's', '!': 'i', '|': 'l', '+': 't', '€': 'e' };
// Fold for name matching: NFKC, invisible removed, lower case, accents stripped, confusables and leet mapped, then every
// character that is not a-z removed (spacing, punctuation, underscores, digits that are not leet).
function fold(s) {
  let t = String(s ?? '').normalize('NFKC').replace(INVISIBLE_G, '').toLowerCase();
  t = t.normalize('NFD').replace(/\p{M}+/gu, '');
  let out = '';
  for (const ch of t) out += CONFUSABLE[ch] ?? LEET[ch] ?? ch;
  return out.replace(/[^a-z]/g, '');
}

// Generic role / system words that never count as a NAME TOKEN on their own (the full folded name still does).
const GENERIC_TOKENS = new Set(['officer', 'officers', 'member', 'members', 'admin', 'administrator', 'guild', 'player', 'support', 'supportai', 'leader', 'leadership',
  'coach', 'guest', 'restored', 'account', 'user', 'system', 'the', 'and', 'not', 'available', 'former', 'test', 'demo', 'bot', 'discord', 'guildhub', 'shotcaller', 'automatic', 'unknown', 'none', 'anonymous', 'notavailableofficer', 'restoredaccount']);
function nameTokens(names) {
  const tokens = new Set();
  for (const raw of names || []) {
    if (typeof raw !== 'string') continue;
    const n = raw.normalize('NFKC').replace(INVISIBLE_G, '').trim();
    if (!n) continue;
    const whole = fold(n);
    if (whole.length >= 3 && !GENERIC_TOKENS.has(whole)) tokens.add(whole);
    // split on separators and on camelCase / letter-digit boundaries
    for (const part of n.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^\p{L}\p{N}]+/u)) {
      const f = fold(part);
      if (f.length >= 3 && !GENERIC_TOKENS.has(f)) tokens.add(f);
    }
  }
  return [...tokens];
}

// Words that may appear capitalised in technical text (sentence starts, UI labels, products, error classes). A pair of
// capitalised words NEITHER of which is listed here is treated as a possible personal name ("Hans Mueller").
const TECH_WORDS = new Set(`a about above access account accounts action actual add added admin administration administrator after again
alert all alliance also an and android announcement any api app application applications apply are area array as at attendance attachment
attachments audit auth authentication authorization auto automatic available back backup bad banner be before beta black blocked board
bot bridge browser bug build builds but button by cache call callback caller cancel cannot card category center change changes channel
channels character characters chart check chrome click client close closed coach coaching code config configuration confirm connect
connection console continue core cpu crash crashed create created critical css daily dark dashboard data database date debug decision
default delete deleted deployment description desktop details dev device diagnostics dialog discord display dm docker does download
dps drop duplicate during edge edit editor emergency empty enable enabled end entry environment error errors eval event events every
expected export external fail failed failure false feature fetch field file filter finish firefox first fix fixed for form found
frame from front gateway gear get github google gpu guild guildhub hdd healer heap help hidden high history home host hotfix how
html http https hub id if image import in info information input install internal invalid ios is it item items javascript job jobs json
just key keyboard last layout leader leadership left level light limit link linux list live load loading local log login logout logs loot
low mac macos main maintenance manager max medium member members memory menu message messages method minor missing mobile mode module
monday more mouse name need network new next no node none normal not note notes notice notification null number object of off officer
officers ok on one only open opera option options or other out overlay override page panel parties party password patch pending
permission permissions phone pin player players please point points post potential potentials preset presets preview priority privacy
production profile promise proxy push queue raid range rate read ready recovery reconciliation redis reference refresh release reload
remote remove removed render report request requests required reset response restart restore result retention retry review role roles
route row rsvp run running safari safe save saved schedule screen screenshot script search second security select send sent server
service session sessions settings setup shotcaller show sign signup skill skillcore slow so some sort source staging start started state
status step steps still stop storage store submit success support sync syntax system tab table tank task test text the then there
thread ticket tickets time timeout title to token too tools total tracking true type typeerror ubuntu ui uncaught undefined unknown
update updated upload url usage use user users using value version video view voice vod vods wait warning web websocket weapon when
which while window windows with without work worker wrong yes you your zone january february march april may june july august september
october november december tuesday wednesday thursday friday saturday sunday i we they he she this that these those my our its what
where why who after-update uptime heap ram mb gb kb ms sec chromium edge vivaldi brave samsung iphone ipad pixel steam twitch youtube
obs cloudflare nginx portainer kubernetes windows11 windows10 rangeerror syntaxerror referenceerror evalerror urierror aggregateerror
internal-server-error`.split(/\s+/).filter(Boolean));
const REPORT_VERBS = '(?:said|says|told|tells|asked|asks|wrote|writes|reported|reports|mentioned|mentions|thinks|noticed|claims|claimed|sent|messaged|pinged|complained)';
const REPORT_PREFIX = '(?:by|from|with|user|player|member|officer|friend|colleague|named|called|mr|mrs|ms|dr|herr|frau|sir|lady|cc|ask|contact|thanks|thank|dear|hi|hello|hey)';

// ISO dates/times that are allowed in technical text (at most 3 per field): strict calendar values only.
const ISO_DT = /\b(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?\b|\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?\b/g;

const PATTERNS = [
  ['Discord mention', /<[@#][!&]?\w+>/],
  ['handle or tag', /(?:^|[^\w@.])@[A-Za-z0-9_.]{2,32}(?![\w@])|\b[\w.]{2,32}#\d{4}\b/],
  ['e-mail address', /[A-Za-z0-9._%+-]+\s*@\s*[A-Za-z0-9-]+(?:\s*\.\s*[A-Za-z0-9-]+)*\s*\.\s*[A-Za-z]{2,}/],
  ['e-mail address (obfuscated)', /[A-Za-z0-9._%+-]+\s*(?:[[({<]\s*at\s*[\])}>]|\s-at-\s|\s+at\s+(?=[A-Za-z0-9-]+\s*(?:[[({<]\s*dot\s*[\])}>]|\s+dot\s+)))\s*[A-Za-z0-9-]+(?:\s*(?:\.|[[({<]\s*dot\s*[\])}>]|\s+dot\s+)\s*[A-Za-z0-9-]+)+/i],
  ['phone number', /(?:\+|\b00)\d{1,3}[\s().\/-]*\d[\d\s().\/-]{5,}\d/],
  ['URL', /\b[a-z][a-z0-9+.-]{1,15}:\/\/\S+|\bwww\.\S+/i],
  ['domain name', /\b[a-z0-9-]{2,63}(?:\.[a-z0-9-]{1,63})*\.(?:com|net|org|de|ch|eu|io|gg|app|dev|info|biz|uk|xyz|tv|fr|nl|pl|ru|cn|jp|online|cloud|ai)\b(?!\.(?:js|json|ts|mjs|cjs))/i],
  ['path to a user directory', /(?:\/home\/|\/Users\/|\/root\b|[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\\\\[^\\\s]+\\|~[\\/])/i],
  ['secret keyword with a value', /\b(?:passw(?:or)?d|passwort|kennwort|passwd|pwd|passcode|pass\s*phrase|passphrase|pin(?:code)?|token|secret|geheimnis|api[\s_-]?key|key|schluessel|credentials?|cookie|session[\s_-]?(?:id|key)|bearer|otp|2fa)s?\b\s*(?:[:=]|=>|->|\b(?:is|was|ist|war|lautet|equals|set\s+to|of|heisst|heißt)\b)\s*\S+/i],
  ['secret keyword with a value', /\b(?:passw(?:or)?d|passwort|kennwort|passwd|pwd|passcode|token|secret|api[\s_-]?key|key|credentials?|cookie|otp)s?\b\s+["'`]?\S*[0-9!#$%^&*~]\S*/i],
  ['hex value', /(?:0x)?(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{10,}/i],
  ['opaque token', /(?=[A-Za-z0-9]*\d[A-Za-z0-9]*\d[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{12,}/],
];

const IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/;
const entropy = (s) => { const f = new Map(); for (const c of s) f.set(c, (f.get(c) || 0) + 1); let h = 0; for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); } return h; };
const printableRatio = (b) => { if (!b.length) return 0; let n = 0; for (const x of b) if ((x >= 0x20 && x < 0x7f) || x === 9 || x === 10 || x === 13) n++; return n / b.length; };

function digitFindings(t) {
  const out = [];
  let dates = 0;
  const masked = t.replace(ISO_DT, () => { dates++; return ' T '; });
  if (dates > 3) out.push('too many timestamps');
  if (/\d{6,}/.test(masked)) out.push('long digit sequence');
  // digit groups split by separators: count the digits of each maximal run joined by up to 3 separator characters
  const re = /\d+(?:[\s\-_.,:;\/'"`|()\[\]{}+*#~=]{1,3}\d+)+/g;
  let m;
  while ((m = re.exec(masked))) { if ((m[0].match(/\d/g) || []).length >= 8) { out.push('digit sequence split by separators'); break; } }
  return out;
}

function personHeuristics(t, vocab = null) {
  const known = (w) => TECH_WORDS.has(w) || (!!vocab && vocab.has(w));
  const out = [];
  const words = t.match(/\b[A-Z][a-z]+(?:[-'][A-Z]?[a-z]+)?\b(?:\s+\b[A-Z][a-z]+(?:[-'][A-Z]?[a-z]+)?\b)+/g) || [];
  for (const seq of words) {
    const ws = seq.split(/\s+/);
    for (let i = 0; i + 1 < ws.length; i++) {
      const a = ws[i].toLowerCase(), b = ws[i + 1].toLowerCase();
      if (!known(a) && !known(b)) { out.push('possible personal name'); return out; }   // "Hans Mueller"
    }
  }
  const unknownCap = (w) => /^[A-Z][a-z]{1,}$/.test(w) && !known(w.toLowerCase());
  for (const m of t.matchAll(new RegExp('\\b([A-Z][a-z]+)\\s+' + REPORT_VERBS + '\\b', 'g'))) if (unknownCap(m[1])) { out.push('possible personal name'); return out; }
  for (const m of t.matchAll(new RegExp('\\b' + REPORT_PREFIX + '\\s+([A-Z][a-z]+)\\b', 'gi'))) if (unknownCap(m[1])) { out.push('possible personal name'); return out; }
  return out;
}

// detect(text, { names, maxLength, extra: [[kind, RegExp]] }) -> [kind, ...] (unique, never values)
// vocabulary: extra non-personal words (e.g. the operator's game configuration: event types, classes, weapons).
function detect(text, { names = [], tokens = null, maxLength = 0, extra = [], depth = 0, vocabulary = null } = {}) {
  const kinds = new Set();
  const raw = String(text ?? '');
  if (!raw) return [];
  if (maxLength > 0 && raw.length > maxLength) kinds.add('text too long to verify');
  if (INVISIBLE.test(raw)) kinds.add('invisible or format characters');
  if (CONTROL.test(raw)) kinds.add('control characters');
  const t = raw.normalize('NFKC').replace(INVISIBLE_G, '');
  if (NON_ASCII_WORD.test(t)) kinds.add('non-ASCII letters (possible name or look-alike characters)');
  for (const [kind, re] of extra) { re.lastIndex = 0; if (re.test(t) || (t !== raw && (re.lastIndex = 0, re.test(raw)))) kinds.add(kind); }
  for (const [kind, re] of PATTERNS) if (re.test(t)) kinds.add(kind);
  for (const k of digitFindings(t)) kinds.add(k);
  // obfuscated IPv4 ("192 . 168 . 1 . 20", "10[.]0[.]0[.]1", "10 dot 0 dot 0 dot 1"): de-obfuscate, then the plain rule
  { const d = t.replace(/\s*(?:\[\s*(?:\.|dot)\s*\]|\(\s*(?:\.|dot)\s*\)|\{\s*(?:\.|dot)\s*\}|\s+dot\s+)\s*/gi, '.').replace(/(\d)\s*\.\s*(?=\d)/g, '$1.');
    if (d !== t && IPV4.test(d) && !IPV4.test(t)) kinds.add('IP address (obfuscated)'); }
  // high-entropy tokens (also letters only: a long random-looking key without digits) and base64-like blobs
  for (const tok of t.match(/[A-Za-z0-9_\-~]{20,}/g) || []) if (entropy(tok) >= 4.2 || tok.length >= 48) { kinds.add('high-entropy token'); break; }
  for (const tok of t.match(/[A-Za-z0-9+/]{24,}={0,2}/g) || []) if (/[A-Z]/.test(tok) && /[a-z]/.test(tok) && /\d/.test(tok) && entropy(tok) >= 4.3) { kinds.add('high-entropy token'); break; }
  // base64 / base64url: decoded text is checked again
  if (depth < 2) for (const tok of t.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g) || []) {
    for (const enc of ['base64', 'base64url']) {
      let b; try { b = Buffer.from(tok.replace(/=+$/, ''), enc); } catch { continue; }
      if (b.length >= 8 && printableRatio(b) >= 0.85) {
        const inner = detect(b.toString('latin1'), { tokens: tokens || nameTokens(names), extra, depth: depth + 1, vocabulary });
        if (inner.length) kinds.add('encoded content (' + inner[0] + ')');
      }
    }
  }
  // names (folded, separator-stripped, substring)
  const ft = fold(t), fr = raw === t ? ft : fold(raw);
  for (const tok of tokens || nameTokens(names)) if (ft.includes(tok) || fr.includes(tok)) { kinds.add('name of a known person or character'); break; }
  if (!kinds.has('name of a known person or character')) for (const k of personHeuristics(t, vocabulary)) kinds.add(k);
  return [...kinds];
}

// Words of a configuration object (game data the operator configured: not personal) as a vocabulary set.
function vocabularyOf(value) {
  const out = new Set();
  const walk = (v, d) => { if (d > 8) return; if (typeof v === 'string') { for (const w of v.split(/[^A-Za-z]+/)) if (w.length >= 2) out.add(w.toLowerCase()); } else if (Array.isArray(v)) v.forEach((x) => walk(x, d + 1)); else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk(x, d + 1)); };
  walk(value, 0);
  return out;
}
module.exports = { vocabularyOf, detect, fold, nameTokens, TECH_WORDS, GENERIC_TOKENS };
