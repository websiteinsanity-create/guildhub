'use strict';
// Protected maintenance mode: privacy Safe Mode and the temporary emergency override (Decision 19, ARCHITECTURE-FREEZE-R
// 3.3, UI concept 15). Fixes GH-X04: Safe Mode used to gate HTTP routes only while scheduler jobs kept processing
// personal data, posting to Discord and writing attendance.
//
// Safe Mode is derived ONLY from the privacy store health (privacyStatus = privacy.safeMode()). A Discord outage,
// rate limit or timeout never enters Safe Mode (Q5).
//
// Background work asks `allows(kind)` before it runs:
//   'personal-data-job'  automatic processing of personal data (reminder recipients, compliance, membership, ...)
//   'attendance-write'   attendance persistence (voice sightings, RSVP fallback credit, automatic tracking)
//   'erasure-job'        scheduled erasures / retention deletions
//   'backup'             ordinary (automatic) backups
//   'discord-notify'     automatic Discord messages (reminders, PINs, daily schedule posts)
// allows() is true outside Safe Mode; in Safe Mode only while an emergency override is active AND the store state is
// readable (not restricted recovery). Unknown kinds are refused in Safe Mode.
//
// Emergency override (INS-032: first release only; remove in the next patch after successful integration validation):
//   - administrator only (enforced by the route via admin.needAdmin with a live check), explicit confirmation, mandatory
//     reason, audited (audit log + append-only override log file when writable), persistent visible warning;
//   - process-local: never persisted, resets on restart, never activated automatically;
//   - refused in restricted recovery (store/pepper unreadable: tombstones and bans cannot be established);
//   - resumes background jobs AND (owner clarification O1, 2026-11-27; enforced by the server.js HTTP gate) reopens normal
//     app access for officers and members. It never undoes tombstones or bans, never bypasses authentication (Safe Mode
//     sign-in stays administrator-only) and never releases restored-account (reconciliation-pending) restrictions:
//     those are decided by the privacy lifecycle and the data markers, which this module does not touch;
//   - refused (409) while `overrideBlock()` names a reason (remediation r8 item 8a: an application-data restore was
//     detected and its reconciliation is pending or the startup scrub was skipped - restored personal data could not be
//     scrubbed or verified, so reopening anything would expose it). A block also makes an active override ineffective.
const fs = require('node:fs');

const KINDS = Object.freeze(['personal-data-job', 'attendance-write', 'erasure-job', 'backup', 'discord-notify']);
// Recovery states in which the store files and the pepper were read, so known tombstones/bans/locks still exist on
// disk and stay enforced through db-level markers; everything else (missing/corrupt/unsafe files, missing or
// mismatched pepper, unknown codes) is restricted recovery.
const OVERRIDABLE = Object.freeze(['state-rollback', 'state-mismatch', 'anchor-missing', 'finalize-pending']);
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const REASON_MIN = 10, REASON_MAX = 500;

function createMaintenance({ privacyStatus, audit = () => {}, now = Date.now, log = console, overrideLogFile = null, overrideBlock = () => null } = {}) {
  if (typeof privacyStatus !== 'function') throw new TypeError('createMaintenance needs privacyStatus');
  let override = null;   // process-local only (INS-032)
  // Diagnostics only (no personal data): completed scheduler passes and how often each kind was held back.
  const scheduler = { ticks: 0, lastTickAt: null, skipped: Object.fromEntries(KINDS.map((k) => [k, 0])) };

  function current() {
    let sm;
    try { sm = privacyStatus(); } catch (e) { sm = { code: 'privacy_store_error', message: e && e.message }; }
    return sm || null;
  }
  // r8 item 8a: { code, message } while the override must not be used, else null. Fails closed.
  function blocked() {
    try { const b = overrideBlock(); return b && typeof b === 'object' ? { code: String(b.code || 'override-blocked'), message: String(b.message || 'The emergency override is not available.') } : null; }
    catch { return { code: 'override-blocked', message: 'The emergency override is not available: its preconditions could not be checked.' }; }
  }
  function state() {
    const sm = current();
    const safeMode = !!sm;
    const code = safeMode ? String(sm.code || 'privacy_store_unavailable') : null;
    const restrictedRecovery = safeMode && !OVERRIDABLE.includes(code);
    const block = safeMode ? blocked() : null;
    const effective = safeMode && !!override && !restrictedRecovery && !block;
    return {
      safeMode, code, restrictedRecovery,
      override: override ? { active: true, by: override.by, reason: override.reason, at: override.at } : null,
      overrideEffective: effective,
      overrideBlocked: block,
      paused: safeMode && !effective ? [...KINDS] : [],
      scheduler: { ticks: scheduler.ticks, lastTickAt: scheduler.lastTickAt, skipped: { ...scheduler.skipped } },
    };
  }
  function allows(kind) {
    const sm = current();
    if (!sm) return true;
    if (!KINDS.includes(kind)) return false;
    const code = String(sm.code || 'privacy_store_unavailable');
    const ok = !!override && OVERRIDABLE.includes(code) && !blocked();
    if (!ok) scheduler.skipped[kind]++;
    return ok;
  }
  function noteTick() { scheduler.ticks++; scheduler.lastTickAt = new Date(now()).toISOString(); }
  function appendOverrideLog(entry) {
    if (!overrideLogFile) return false;
    try { fs.appendFileSync(overrideLogFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'a' }); return true; }
    catch (e) { try { log.error?.('[maintenance] override log not writable: ' + (e.code || e.message)); } catch { /* never break */ } return false; }
  }

  // INS-032: emergency override entry point (first release only).
  function activateOverride({ adminKey, reason, confirm } = {}) {
    const st = state();
    if (!st.safeMode) throw httpError(409, 'Safe Mode is not active; there is nothing to override.', 'not-safe-mode');
    if (st.restrictedRecovery) throw httpError(409, 'Restricted recovery: the privacy store or its pepper cannot be read, so erasures and bans cannot be established. The override is not available; restore the privacy store files.', 'restricted-recovery');
    const block = blocked();
    if (block) throw httpError(409, block.message, block.code);
    if (confirm !== true) throw httpError(400, 'Confirm the warning to activate the override.', 'confirmation-required');
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (why.length < REASON_MIN || why.length > REASON_MAX) throw httpError(400, `A reason of ${REASON_MIN}-${REASON_MAX} characters is required.`, 'reason-required');
    if (typeof adminKey !== 'string' || !adminKey) throw httpError(403, 'Administrator only.');
    if (override) throw httpError(409, 'The override is already active.', 'already-active');
    const at = new Date(now()).toISOString();
    const entry = { at, action: 'activate', adminKey, code: st.code, reason: why, processLocal: true };
    // Audited before it takes effect: if the audit log cannot record it, the override is not activated.
    audit({ key: adminKey, name: 'Administrator' }, 'maintenance.override.activate', { type: 'system', id: st.code, name: 'Safe Mode' },
      `Temporary emergency override activated in Safe Mode (${st.code}); background jobs resume and officers and members regain normal app access until restart or the end of the override. Reason: ${why}`, null, { code: st.code });
    const logged = appendOverrideLog(entry);
    override = { by: adminKey, reason: why, at };
    try { log.warn?.(`[maintenance] EMERGENCY OVERRIDE ACTIVE (Safe Mode ${st.code}); resets on restart.`); } catch { /* never break */ }
    return { ...state(), logged };
  }
  // INS-032: ends the override early (otherwise it ends with the process).
  function deactivateOverride({ adminKey } = {}) {
    if (!override) return state();
    const st = state();
    try { audit({ key: String(adminKey || ''), name: 'Administrator' }, 'maintenance.override.deactivate', { type: 'system', id: st.code || '', name: 'Safe Mode' }, 'Temporary emergency override ended by an administrator.'); } catch { /* still end it */ }
    appendOverrideLog({ at: new Date(now()).toISOString(), action: 'deactivate', adminKey: String(adminKey || ''), code: st.code });
    override = null;
    return state();
  }
  return { state, allows, activateOverride, deactivateOverride, noteTick, KINDS };
}

module.exports = { createMaintenance, KINDS, OVERRIDABLE };
