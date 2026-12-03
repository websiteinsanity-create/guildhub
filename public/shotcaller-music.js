/* Guild-local music library and active-session playback. */
(() => {
  const base = '/api/shotcaller/music';
  const canPlay = () => !S.user?.support && !S.user?.readOnly && (isOfficer() || S.user?.isAdmin === true);
  const canManage = () => canPlay() && S.user?.isAdmin === true;
  const text = value => esc(String(value ?? ''));
  let panel, busy = false;
  function show(view) {
    panel = view;
    openDialog('<section id="sc-music-panel" class="iau-block" aria-live="polite"></section>', true);
    draw(view, 'Loading music library…');
  }
  function draw(view, message) {
    const target = $('#sc-music-panel');
    if (!target || view !== panel) return;
    const state = view.data;
    const tracks = Array.isArray(state?.tracks) ? state.tracks : [];
    const dialogTitle = view.manage ? 'Music Library' : 'Session Music';
    const action = (name, label) => '<button type="button" class="btn" data-act="sc-music-command" data-operation="' + name + '">' + label + '</button>';
    const option = (id, name, selected) => '<option value="' + text(id) + '"' + (id === selected ? ' selected' : '') + '>' + text(name) + '</option>';
    const trackLabel = id => tracks.find(t => t.id === id)?.name || 'Unknown track';
    const playback = state?.playback;
    const playing = playback?.current ? (playback.paused ? 'Paused: ' : 'Playing: ') + trackLabel(playback.current) : 'Nothing playing';
    target.innerHTML = '<header class="iau-detail-head"><h2>' + dialogTitle + '</h2><button class="btn sm" type="button" data-act="dlg-close">Close</button></header>' +
      '<p class="muted" role="status">' + text(message || (state?.enabled ? '' : 'Music is disabled or not available.')) + '</p>' +
      (!state?.enabled ? '' : view.manage ?
        '<form data-form="sc-music-upload"><div class="field"><label>Title <input name="name" maxlength="100" required></label></div>' +
        '<div class="field"><label>Audio file <input name="file" type="file" accept=".wav,.mp3,.ogg" required></label></div>' +
        '<p class="muted">WAV, MP3 or Ogg, up to 9 MiB and 4 minutes.</p><button class="btn primary" type="submit">Add track</button></form>' +
        '<h3>Tracks (' + tracks.length + ')</h3>' + (tracks.length ? '<ul>' + tracks.map(t => '<li>' + text(t.name) +
          ' <button type="button" class="btn sm" data-act="sc-music-delete" data-id="' + text(t.id) + '">Remove</button></li>').join('') + '</ul>' : '<p>No tracks yet.</p>') :
        '<p>' + text(playing) + '</p><p class="muted">' + (playback?.tracks?.length || 0) + ' queued</p>' +
        '<div class="field"><label>Track <select name="track"><option value="">From queue / resume</option>' +
          tracks.map(t => option(t.id, t.name, view.track)).join('') + '</select></label></div>' +
        '<div class="field"><label>Current party voice channel <select name="channel"><option value="">Choose a channel</option>' +
          view.parties.map(p => option(p.channelId, p.name, view.channel || playback?.channelId)).join('') + '</select></label></div>' +
        (playback ? '<div class="dlg-actions">' + action('play', 'Play / Resume') + action('enqueue', 'Add to queue') +
          action('pause', 'Pause music') + action('skip', 'Skip') + action('stop', 'Stop music') + '</div>' : '<p>No active session.</p>') +
        '<button type="button" class="btn sm" data-act="sc-music-refresh">Refresh playback status</button>');
  }
  async function load(view, message) {
    try {
      view.data = await api(base + (view.manage ? '/library' : ''));
      if (view === panel && $('#dlg')?.open) draw(view, message);
    } catch (error) {
      if (message) throw error;
      if (view === panel && $('#dlg')?.open) draw(view, error.message);
    }
  }
  async function run(view, operation, message) {
    if (!view || busy) return;
    busy = true;
    const buttons = [...($('#sc-music-panel')?.querySelectorAll('button:not([data-act="dlg-close"])') || [])];
    buttons.forEach(b => b.disabled = true);
    try {
      await operation();
      if ($('#dlg')?.open && panel === view) {
        try { await load(view, message); } catch { draw(view, 'Action accepted, but the latest state could not be loaded. Refresh before retrying.'); }
      }
    } catch (error) {
      if ($('#dlg')?.open && panel === view) draw(view, error.message);
    } finally { busy = false; buttons.forEach(b => b.disabled = false); }
  }
  ACTIONS['sc-music-library'] = () => {
    if (!canManage() || busy) return;
    const view = { manage: true }; show(view); return load(view);
  };
  ACTIONS['sc-music-open'] = () => {
    if (!canPlay() || busy || !SC.data?.active || !SC.data.sessionId) return;
    const view = { sessionId: SC.data.sessionId, parties: (SC.data.parties || []).filter(p => p.channelId) };
    show(view); return load(view);
  };
  ACTIONS['sc-music-refresh'] = () => {
    if (!panel || busy || !canPlay()) return;
    const view = panel;
    return run(view, async () => {});
  };
  ACTIONS['sc-music-command'] = (button, { operation }) => {
    const view = panel;
    if (!view || view.manage || !canPlay() || busy) return;
    const root = $('#sc-music-panel');
    view.track = root.querySelector('[name="track"]').value;
    view.channel = root.querySelector('[name="channel"]').value;
    if (operation === 'play' && !view.channel) return draw(view, 'Choose a party voice channel.');
    if (operation === 'enqueue' && !view.track) return draw(view, 'Choose a track to queue.');
    const payload = { action: operation, sessionId: view.sessionId };
    if (operation === 'play') payload.channelId = view.channel;
    if (['play','enqueue'].includes(operation) && view.track) payload.trackId = view.track;
    return run(view, () => api(base, 'POST', payload));
  };
  ACTIONS['sc-music-delete'] = (button, { id }) => {
    if (!panel?.manage || !canManage() || busy || !confirm('Remove this track from the guild library?')) return;
    return run(panel, () => api(base + '/library', 'POST', { action: 'delete', trackId: id }), 'Track removed.');
  };
  FORMS['sc-music-upload'] = (form, fields) => {
    const view = panel;
    if (!view?.manage || !canManage() || busy) return;
    const file = form.querySelector('input[type="file"]')?.files?.[0];
    const format = file?.name.split('.').pop().toLowerCase();
    if (!file || !['wav','mp3','ogg'].includes(format) || !file.size || file.size > 9 * 1024 * 1024) {
      return draw(view, 'Choose a WAV, MP3 or Ogg file up to 9 MiB.');
    }
    const name = String(fields.name || '').trim();
    return run(view, async () => {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new Error('Could not read the audio file.'));
        reader.readAsDataURL(file);
      });
      return api(base + '/library', 'POST', { action: 'upload', name, format, base64: data });
    }, 'Track added.');
  };
})();
