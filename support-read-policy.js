// Deny by default. New endpoints must be explicitly reviewed before support can read them.
// No backup exports, credential settings, or mutation methods are permitted.
// r10 item 2 (O9 + INS-026 Option A): SupportAI is an external AI service. Only paths with an anonymized TECHNICAL view
// (support-technical.js: allow-list projection + fail-closed detection, blocked on residue) remain. Removed because no
// meaningful anonymized technical view exists: /api/attendance-stats, /api/admin/audit (entries), /api/admin/duplicate-
// characters, /api/admin/gear-sections, /api/admin/skillcores/catalog, /api/discord/channels, /api/discord/roles,
// /api/admin/dm-test, /api/admin/voice-test, /api/shotcaller/status, /api/shotcaller/voice-channels, event tracking state
// and live voice tracking, gear threads and their chat, mercenary event pages.
const exact=new Set([
 '/api/state','/api/config','/api/admin/diagnostics',
 '/api/admin/audit/actions','/api/admin/discord-check'
]);
module.exports=(method,pathname)=>method==='GET' && exact.has(pathname);
