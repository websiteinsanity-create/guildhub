'use strict';
// Joint integration (Shotcaller audit remediation): one process-wide guard for every GuildHub -> Shotcaller call
// (server-shotcaller.js and server-alliance.js reach the same bot from the same address).
//
// SEC-5: the bot locks an address out for 60 s after 20 failed authentications in 60 s (429 + Retry-After), even for
// the right key. GuildHub polls from several places at once, so a wrong key would hit that lockout within seconds and
// keep re-arming it. After a 401 or 429 GuildHub stops calling the bot (401: 15 s doubling to 5 min; 429: the bot's
// Retry-After, default 60 s) and answers 503 locally. Any successful answer clears the hold. Never persisted.
//
// Rejections become operator messages: 409 = the session changed or is busy (refresh, never retry blindly);
// 503 = restart, recovery, pending party/channel creation (ATT-2) or gateway not ready (retryable, Retry-After).
// A bot 401 is GuildHub's configuration problem and is never relayed as 401 (the browser would treat it as a logout).
let hold = null, strikes = 0;
const defaultMake = (status, message) => Object.assign(new Error(message), { status });
const retryable = (make, status, message, seconds) => Object.assign(make(status, message), { retryable: true, retryAfter: Math.max(1, Math.ceil(seconds)) });

function hold401or429(seconds, reason) {
  hold = { until: Date.now() + seconds * 1000, reason };
  console.warn(`[shotcaller] ${reason}; GuildHub pauses all Shotcaller requests for ${seconds} s.`);
}
// Throws while a hold is active; call before every request to the bot.
function before(make = defaultMake) {
  if (hold && Date.now() < hold.until)
    throw retryable(make, 503, `Shotcaller requests are paused after an authentication failure (${hold.reason}). Check SHOTCALLER_API_KEY; retry later.`, (hold.until - Date.now()) / 1000);
}
function success() { hold = null; strikes = 0; }
// res: a fetch Response (status, headers.get); data: its parsed JSON body. Returns the error to throw.
function failure(res, data, make = defaultMake) {
  const said = data && typeof data.error === 'string' && data.error ? data.error.slice(0, 300) : '';
  const header = (n) => { try { return Number(res.headers.get(n)); } catch { return NaN; } };
  if (res.status === 401) {
    strikes++; const seconds = Math.min(300, 15 * 2 ** (strikes - 1));
    hold401or429(seconds, 'API key rejected (401)');
    return retryable(make, 502, `Shotcaller rejected GuildHub's API key (SHOTCALLER_API_KEY must equal the bot's CONTROL_API_KEY). Requests are paused for ${seconds} s.`, seconds);
  }
  if (res.status === 429) {
    const seconds = Math.min(900, Math.max(1, header('retry-after') || 60));
    hold401or429(seconds, 'locked out after repeated failed authentications (429)');
    return retryable(make, 503, `Shotcaller has temporarily locked GuildHub out after repeated failed authentications. Requests are paused for ${seconds} s.`, seconds);
  }
  if (res.status === 503) {
    const seconds = Math.min(300, Math.max(1, header('retry-after') || 5));
    // upstream503: Shotcaller ITSELF answered 503 (restart, recovery, degraded session, pending party add/create, gateway
    // not ready). GuildHub's own auth hold above is also a 503 but is never marked: O16 treats only the upstream wait
    // state specially on the snapshot attendance path (server-shotcaller.js runCheckSafe).
    return Object.assign(retryable(make, 503, (said || 'Shotcaller is not ready.') + ' Shotcaller is restarting, recovering or finishing a channel operation; retry shortly.', seconds), { upstream503: true });
  }
  if (res.status === 409) return make(409, (said || 'Shotcaller rejected the change because the session changed or is busy.') + (/refresh/i.test(said) ? '' : ' Refresh and check the current state before trying again.'));
  return make(res.status, said || 'Shotcaller rejected the request.');
}
module.exports = { before, success, failure };
