// Ticket Center - Attachment Privacy Review (Decision 17, UI concept 13) and free-text review (Decision 16, concept 12).
// Lives in Admin > Privacy & Recovery (ARCHITECTURE-FREEZE-R 1: one group inside the existing Admin area), the least
// intrusive place: no new navigation entry, and officers who are not administrators never get a review surface.
// Administrator-only: the server enforces admin.needAdmin on every /api/tickets/review route; this file only renders
// what the server returns (a non-administrator sees the server's 403 message). Uses the GuildHub design system
// (.panel, .stats/.stat, .btn, openDialog, .dlg-actions). Restricted originals are fetched only into this dialog and
// released when it closes; nothing is cached.
(function () {
  const TR = { data: null, error: '', busy: false, loaded: false, urls: [] };
  const REASON = { 'officer-loss': 'Former officer attribution expired', erasure: 'Privacy erasure', 'erasure-rewrite': 'Erasure rewrite', manual: 'Manual anonymization',
    restore: 'Restored data re-anonymized', 'restore-unverified': 'Restored data could not be verified', 'ambiguous-name': 'Shared name mentioned' };
  const when = (iso) => { try { return iso ? new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'; } catch { return iso; } };
  const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  async function load(force) {
    if (TR.busy) return;
    TR.busy = true;
    try { TR.data = await api('/api/tickets/review'); TR.error = ''; }
    catch (e) { TR.data = null; TR.error = e.message || 'Could not load the privacy review.'; }
    finally { TR.busy = false; TR.loaded = true; }
    if (force !== false) render();
  }
  function item(it) {
    const kind = it.kind === 'image' ? 'Screenshot' : 'Log';
    const what = it.rewritePending ? 'erasure rewrite pending &bull; original withheld' : it.kind === 'image' ? 'inspect visible content and metadata' : 'inspect identifiers and secrets';
    const deadline = it.exception ? `exception: kept beyond the deadline` : it.due ? `${it.overdue ? 'overdue since' : 'deleted on'} ${esc(when(it.due))}` : '';
    return `<div class="panel tr-row"><div class="tr-main"><b>${esc(it.name)}</b>
      <div class="muted small">${kind} &bull; ${esc(it.ticket)} &bull; ${what}</div>
      <div class="muted small">${esc(REASON[it.reason] || it.reason)}${it.by ? ' &bull; uploaded by ' + esc(it.by) : ''}${deadline ? ' &bull; ' + deadline : ''}</div></div>
      <button class="btn sm" data-act="tr-open" data-t="${esc(it.ticket)}" data-a="${esc(it.id)}">${it.rewritePending ? 'Delete&hellip;' : 'Keep / Redact / Delete'}</button></div>`;
  }
  function textRow(x) {
    return `<div class="panel tr-row"><div class="tr-main"><b>${esc(x.ticket)} &ndash; ${esc(x.title)}</b><div class="muted small">Free text &bull; ${esc(REASON[x.reason] || x.reason)} &bull; since ${esc(when(x.since))}${x.due ? ` &bull; ${x.overdue ? 'overdue since' : 'removed automatically on'} ${esc(when(x.due))}` : ''}</div></div>
      <button class="btn sm" data-act="tr-text" data-t="${esc(x.ticket)}">Review text</button></div>`;
  }
  function panel() {
    const h = '<h3>Attachment Privacy Review</h3>';
    if (!TR.loaded) { load(); return `<div class="panel tr-panel">${h}<p class="muted">Loading&hellip;</p></div>`; }
    if (TR.error) return `<div class="panel tr-panel">${h}<p class="muted">${esc(TR.error)}</p><button class="btn sm" data-act="tr-reload">Try again</button></div>`;
    const d = TR.data, c = d.counts;
    return `<div class="panel tr-panel">${h}
      <p class="muted" style="margin-top:0">Ticket Center &bull; ${c.pending} restricted attachment(s) &bull; Admin only</p>
      <div class="stats">
        <div class="stat"><div class="k">Pending</div><div class="v">${c.pending}</div><div class="s">${c.texts} ticket text(s) to check</div></div>
        <div class="stat"><div class="k">Reviewed</div><div class="v">${c.reviewed}</div><div class="s">Kept or redacted</div></div>
        <div class="stat"><div class="k">Access</div><div class="v">${c.pending ? 'Restricted' : 'Normal'}</div><div class="s">No download, preview or export until resolved</div></div>
      </div>
      ${d.items.map(item).join('')}
      ${d.texts.map(textRow).join('')}
      ${!d.items.length && !d.texts.length ? '<p class="muted">Nothing waits for a privacy review.</p>' : ''}
      <div class="panel tr-row"><div class="tr-main"><b>Review deadline</b><div class="muted small">${d.reviewDays} days from the start of the review obligation (retention setting). Unresolved attachments are deleted then, unless an exception with a reason is recorded.${d.personalDataJobs !== 'running' ? ' Automatic deletion is paused (maintenance); deadlines are kept.' : ''}</div></div></div>
      <div class="panel tr-row" style="margin-bottom:0"><div class="tr-main"><b>Pending changes</b><div class="muted small">${c.rewritePending ? c.rewritePending + ' erasure rewrite(s) failed and are retried; ' : ''}Failed rewrites remain pending; unresolved bytes stay restricted.</div></div></div>
    </div>`;
  }
  const find = (tid, aid) => TR.data && TR.data.items.find((x) => x.ticket === tid && x.id === aid);
  async function fetchFile(it) {
    const res = await fetch(`/api/tickets/review/${encodeURIComponent(it.ticket)}/${it.id}/file`, { credentials: 'same-origin', headers: typeof token !== 'undefined' && token ? { Authorization: 'Bearer ' + token } : {} });
    if (!res.ok) { let m = 'The file could not be loaded.'; try { m = (await res.json()).error || m; } catch {} throw new Error(m); }
    return res.blob();
  }
  function release() { for (const u of TR.urls) URL.revokeObjectURL(u); TR.urls = []; }
  async function post(path, body, msg) {
    try { await api(path, 'POST', body); closeDialog(); release(); if (msg) toast(msg); } catch (e) { const er = document.querySelector('#dlg .tr-err'); if (er) er.textContent = e.message; else toast(e.message, true); return; }
    await load();
  }
  // ---- item dialog
  async function open(tid, aid) {
    const it = find(tid, aid); if (!it) return;
    const head = `<h2>${esc(it.name)}</h2><p class="muted" style="margin-top:0">${esc(it.ticket)} &bull; ${esc(REASON[it.reason] || it.reason)}${it.due ? ' &bull; deadline ' + esc(when(it.due)) : ''}</p>`;
    const exc = it.exception ? `<p class="muted small">Exception recorded ${esc(when(it.exception.at))}: ${esc(it.exception.reason)} <button type="button" class="btn sm" data-act="tr-exc-clear" data-t="${esc(tid)}" data-a="${esc(aid)}">Remove exception</button></p>` : '';
    const actions = (extra) => `<p class="tr-err" role="alert"></p><div class="dlg-actions"><button type="button" class="btn" data-act="tr-close">Close</button>${extra}</div>`;
    if (it.rewritePending) {
      openDialog(`${head}<p>The erasure rewrite of this file failed and is retried automatically. The original is withheld and cannot be viewed. You can delete the file now.</p>
        ${actions(`<button type="button" class="btn danger" data-act="tr-delete" data-t="${esc(tid)}" data-a="${esc(aid)}">Delete file</button>`)}`, true);
      return;
    }
    let body = '';
    try {
      const blob = await fetchFile(it);
      if (it.kind === 'image') { const u = URL.createObjectURL(blob); TR.urls.push(u); body = `<div class="tr-canvas-wrap"><canvas class="tr-canvas" data-src="${u}" aria-label="Screenshot; drag to mark areas to black out"></canvas></div><p class="muted small">Drag on the image to mark areas that show names, avatars or other personal data. <button type="button" class="btn sm" data-act="tr-undo">Undo last area</button></p>`; }
      else { const lines = (await blob.text()).split('\n'); body = `<div class="tr-log" role="group" aria-label="Log lines">${lines.map((l, i) => `<label class="tr-line"><input type="checkbox" name="line" value="${i}"><code>${esc(l) || '&nbsp;'}</code></label>`).join('')}</div>
        <div class="field"><label for="tr-pat">Also redact every occurrence of (one pattern per line, at least 3 characters)</label><textarea id="tr-pat" rows="2"></textarea></div>`; }
    } catch (e) { body = `<p class="muted">${esc(e.message)}</p>`; }
    openDialog(`${head}${body}${exc}
      ${it.exception ? '' : `<div class="field"><label for="tr-exc">Exception reason (keeps the file restricted beyond the deadline)</label><input id="tr-exc" maxlength="500" placeholder="Documented reason, e.g. legal hold"></div>`}
      ${actions(`${it.exception ? '' : `<button type="button" class="btn" data-act="tr-exc" data-t="${esc(tid)}" data-a="${esc(aid)}">Set exception</button>`}
        <button type="button" class="btn danger" data-act="tr-delete" data-t="${esc(tid)}" data-a="${esc(aid)}">Delete</button>
        <button type="button" class="btn" data-act="tr-redact" data-t="${esc(tid)}" data-a="${esc(aid)}">Redact</button>
        <button type="button" class="btn primary" data-act="tr-keep" data-t="${esc(tid)}" data-a="${esc(aid)}">Keep (no personal data)</button>`)}`, true);
    const cv = document.querySelector('#dlg canvas.tr-canvas');
    if (cv) setupCanvas(cv);
  }
  // Rectangle blackout on a canvas at the image's own resolution (the server checks the areas and re-encodes).
  function setupCanvas(cv) {
    const img = new Image();
    cv._rects = [];
    const draw = (extra) => { const g = cv.getContext('2d'); g.drawImage(img, 0, 0); g.fillStyle = '#000'; for (const r of [...cv._rects, ...(extra ? [extra] : [])]) g.fillRect(r.x, r.y, r.w, r.h); };
    cv._draw = draw;
    img.onload = () => { cv.width = img.naturalWidth; cv.height = img.naturalHeight; draw(); };
    img.src = cv.dataset.src;
    let start = null;
    const pt = (e) => { const b = cv.getBoundingClientRect(); return { x: Math.max(0, Math.min(cv.width, Math.round((e.clientX - b.left) * cv.width / b.width))), y: Math.max(0, Math.min(cv.height, Math.round((e.clientY - b.top) * cv.height / b.height))) }; };
    const rect = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
    cv.addEventListener('pointerdown', (e) => { start = pt(e); cv.setPointerCapture(e.pointerId); });
    cv.addEventListener('pointermove', (e) => { if (start) draw(rect(start, pt(e))); });
    cv.addEventListener('pointerup', (e) => { if (!start) return; const r = rect(start, pt(e)); start = null; if (r.w >= 1 && r.h >= 1) cv._rects.push(r); draw(); });
  }
  ACTIONS['tr-reload'] = () => load();
  ACTIONS['tr-close'] = () => { closeDialog(); release(); };
  ACTIONS['tr-open'] = (el, d) => open(d.t, d.a);
  ACTIONS['tr-undo'] = () => { const cv = document.querySelector('#dlg canvas.tr-canvas'); if (cv && cv._rects.length) { cv._rects.pop(); cv._draw(); } };
  const rev = (tid) => (TR.data.items.find((x) => x.ticket === tid) || TR.data.texts.find((x) => x.ticket === tid) || {}).rev;
  ACTIONS['tr-keep'] = (el, d) => post(`/api/tickets/review/${encodeURIComponent(d.t)}/${d.a}`, { action: 'keep', rev: rev(d.t) }, 'Kept. The attachment is available again.');
  ACTIONS['tr-delete'] = (el, d) => {
    if (!el.dataset.sure) { el.dataset.sure = '1'; el.textContent = 'Click again to delete permanently'; return; }
    post(`/api/tickets/review/${encodeURIComponent(d.t)}/${d.a}`, { action: 'delete', rev: rev(d.t) }, 'Attachment deleted.');
  };
  ACTIONS['tr-exc'] = (el, d) => post(`/api/tickets/review/${encodeURIComponent(d.t)}/${d.a}/exception`, { reason: (document.querySelector('#tr-exc') || {}).value || '', rev: rev(d.t) }, 'Exception recorded.');
  ACTIONS['tr-exc-clear'] = (el, d) => post(`/api/tickets/review/${encodeURIComponent(d.t)}/${d.a}/exception`, { clear: true, rev: rev(d.t) }, 'Exception removed.');
  ACTIONS['tr-redact'] = (el, d) => {
    const cv = document.querySelector('#dlg canvas.tr-canvas');
    if (cv) {
      if (!cv._rects.length) { document.querySelector('#dlg .tr-err').textContent = 'Mark at least one area first.'; return; }
      cv._draw();
      const data = cv.toDataURL('image/png').split(',')[1];
      return post(`/api/tickets/review/${encodeURIComponent(d.t)}/${d.a}`, { action: 'redact', rev: rev(d.t), rects: cv._rects, data }, 'Redacted copy saved; the original was removed.');
    }
    const lines = [...document.querySelectorAll('#dlg input[name=line]:checked')].map((x) => Number(x.value));
    const patterns = String((document.querySelector('#tr-pat') || {}).value || '').split('\n').map((x) => x.trim()).filter(Boolean);
    post(`/api/tickets/review/${encodeURIComponent(d.t)}/${d.a}`, { action: 'redact', rev: rev(d.t), lines, patterns }, 'Redacted log saved.');
  };
  // r8 item 12: the flagged text is withheld from officers (and from exports) until this review; it is loaded here from the
  // administrator-only route. Unreviewed flagged text is removed at the deadline; everything else in the ticket stays.
  ACTIONS['tr-text'] = async (el, d) => {
    const x = TR.data.texts.find((y) => y.ticket === d.t); if (!x) return;
    let v = null; try { v = await api(`/api/tickets/review/${encodeURIComponent(d.t)}/text`); } catch (e) { toast(e.message, true); return; }
    const LBL = { description: 'Description', steps: 'Steps to reproduce', expected: 'Expected behavior', actual: 'Actual behavior', notes: 'Notes', diagnostics: 'Technical details' };
    const items = [...Object.entries(v.fields || {}).map(([k, t]) => `<div class="field"><b>${esc(LBL[k] || k)}</b><pre class="tr-text">${esc(t)}</pre></div>`),
      ...(v.comments || []).map((c) => `<div class="field"><b>Note &ndash; ${esc(c.author)} &bull; ${esc(when(c.at))}</b><pre class="tr-text">${esc(c.text)}</pre></div>`)].join('') || '<p class="muted">No text is flagged in this ticket.</p>';
    openDialog(`<h2>Free-text review &ndash; ${esc(x.ticket)}</h2><p>Former officer names, Discord IDs and profile links were replaced automatically. The flagged text below is withheld from officers and exports until you keep or redact it${v.due ? `; if nobody reviews it, it is removed on ${esc(when(v.due))} (technical details stay)` : ''}.</p>
      ${items}
      <div class="field"><label for="tr-tpat">Redact every occurrence of (one per line, at least 3 characters)</label><textarea id="tr-tpat" rows="3"></textarea></div>
      <p class="tr-err" role="alert"></p><div class="dlg-actions"><button type="button" class="btn" data-act="tr-close">Close</button>
      <button type="button" class="btn" data-act="tr-text-redact" data-t="${esc(x.ticket)}">Redact</button><button type="button" class="btn primary" data-act="tr-text-keep" data-t="${esc(x.ticket)}">Nothing personal left &ndash; keep</button></div>`);
  };
  ACTIONS['tr-text-keep'] = (el, d) => post(`/api/tickets/review/${encodeURIComponent(d.t)}/text`, { action: 'keep', rev: rev(d.t) }, 'Text review completed.');
  ACTIONS['tr-text-redact'] = (el, d) => post(`/api/tickets/review/${encodeURIComponent(d.t)}/text`, { action: 'redact', rev: rev(d.t), patterns: String(document.querySelector('#tr-tpat').value || '').split('\n').map((x) => x.trim()).filter(Boolean) }, 'Text redacted.');
  AFTER_RENDER.push((page) => { if (page !== 'admin') { TR.loaded = false; TR.data = null; release(); } });
  // One "Privacy & Recovery" group inside Admin: find-or-create, so S1/S2 panels and this one load in any order.
  if (typeof ADMIN_CATEGORIES !== 'undefined') {
    let cat = ADMIN_CATEGORIES.find((c) => c[0] === 'privacy');
    if (!cat) { cat = ['privacy', 'Privacy & Recovery', []]; ADMIN_CATEGORIES.push(cat); }
    cat[2].push(panel);
  }
})();
