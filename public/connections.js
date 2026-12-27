'use strict';
// Source-specific setup and supported import paths. Secrets only cross the
// desktop IPC bridge; no credential is put in a URL, localStorage or HTTP body.
window.Connections = (() => {
  const $ = id => document.getElementById(id);
  let active = false, timer = null, refreshing = false, gmailDirty = false, setupShown = false, lastGmailImport = null, lastPhotosImport = null, lastPickerImport = null, latestPicker = null;
  const desktop = window.desktop?.available ? window.desktop : null;
  const feedbackUntil = new Map();
  const post = (url, body = {}) => requestJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  function note(id, text, error = false, feedback = false) {
    if (!feedback && (feedbackUntil.get(id) || 0) > Date.now()) return;
    if (feedback) feedbackUntil.set(id, Date.now() + 8000);
    const node = $(id); if (node) { node.textContent = text; node.className = (error ? 'bad-text' : 'muted') + ' small'; }
  }
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.reduceMotion === 'true';
  const date = value => value ? new Date(value).toLocaleString() : '';
  async function action(button, fn, statusId) {
    if (button.disabled) return;
    button.disabled = true; button.dataset.working = 'true';
    try { const result = await fn(); if (result && result.ok === false) throw new Error(result.error || 'This action could not complete.'); }
    catch (error) { note(statusId, error.message || 'Could not complete this action.', true, true); }
    finally { delete button.dataset.working; button.disabled = false; await refresh(); }
  }

  function setupPhotos() {
    const host = $('gp-sec'); if (!host) return;
    const heading = host.querySelector('.sec-title'); heading.textContent = 'Google Photos';
    const existing = [...host.children].filter(node => node !== heading && !node.contains($('gp-where')));
    const experimental = document.createElement('details'); experimental.id = 'gp-browser-details';
    const summary = document.createElement('summary'); summary.textContent = 'Automatic timeline import · experimental'; experimental.append(summary);
    experimental.open = true;
    for (const node of existing) experimental.append(node);
    const primary = document.createElement('div');
    primary.innerHTML = `<p class="muted small">Import your Google Photos export with original files and dates. This works without signing in inside WhatsBackUp.</p>
      <ol class="muted small"><li><a href="https://takeout.google.com/" target="_blank" rel="noopener">Open Google Takeout</a> in your normal browser and select Google Photos.</li><li>Download every ZIP part and extract them into one folder.</li><li>Choose the extracted Google Photos folder below. Already imported files are skipped.</li></ol>
      <label class="lbl" for="gp-takeout-folder">Extracted Google Photos folder</label>
      <div class="row wrap"><input id="gp-takeout-folder" class="txt" style="width:100%;min-width:0" placeholder="C:\\Downloads\\Takeout\\Google Photos" autocomplete="off" spellcheck="false"></div>
      <div class="row wrap"><button id="gp-takeout-pick" type="button" class="btn">Choose folder…</button><button id="gp-takeout-import" type="button" class="btn primary">Import exported folder</button><button id="gp-takeout-stop" type="button" class="btn hidden">Stop import</button></div>
      <p id="gp-takeout-status" class="muted small" role="status" aria-live="polite"></p><p id="gp-takeout-last" class="muted small"></p>
      <p class="muted small">Copies photos and videos into this archive; your export is kept. JSON sidecars supply dates and descriptions. This is a local import, not automatic Google Photos synchronization. <a href="https://support.google.com/accounts/answer/3024190" target="_blank" rel="noopener">Google’s export guide</a></p>`;
    const takeoutDetails = document.createElement('details'); takeoutDetails.id = 'gp-takeout-details';
    const takeoutSummary = document.createElement('summary'); takeoutSummary.textContent = 'Import a whole-library export with Google Takeout'; takeoutDetails.append(takeoutSummary, primary);
    const picker = document.createElement('div'); picker.id = 'gp-picker-panel';
    picker.innerHTML = `<p class="muted small">Connect through Google’s official photo picker in your normal browser. Choose the photos and videos you want to import, then bring that selection into this archive.</p>
      <div class="row wrap"><button id="gp-picker-connect" class="btn primary" type="button">Connect Picker…</button><button id="gp-picker-choose" class="btn" type="button">Choose photos…</button><button id="gp-picker-import" class="btn" type="button">Import selection</button><button id="gp-picker-stop" class="btn hidden" type="button">Cancel selection</button><button id="gp-picker-disconnect" class="btn danger" type="button">Disconnect Picker</button></div>
      <p id="gp-picker-status" class="muted small" role="status" aria-live="polite">Checking Google Photos connection…</p><p id="gp-picker-last" class="muted small"></p>
      <div class="row wrap"><button id="gp-picker-check" class="btn small hidden" type="button">Check selection</button><button id="gp-picker-setup" class="btn small" type="button">Google connection setup</button></div>
      <p class="muted small">Only the items you select are accessible. Up to 2,000 items per selection and 2 GB per downloaded file. Google photo downloads omit location metadata; videos are Google’s high-quality transcoded downloads. Use Takeout below when you need the full export and original files.</p>`;
    const manual = document.createElement('details');
    const label = document.createElement('summary');
    label.textContent = 'Choose photos manually with Google Picker';
    manual.append(label, picker);
    const view = document.createElement('button');
    view.type = 'button'; view.className = 'btn small'; view.textContent = 'View in Library'; view.onclick = () => showFiles('googlephotos');
    heading.after(experimental, manual, takeoutDetails, view);
    const googleSetup = () => { const details = $('gmail-setup'); if (details) details.open = true; $('gmail-client-id')?.focus(); $('gmail-sec')?.scrollIntoView({ block: 'start', behavior: calm() ? 'auto' : 'smooth' }); };
    $('gp-picker-setup').onclick = googleSetup;
    $('gp-picker-connect').onclick = event => action(event.currentTarget, async () => {
      if (!latestPicker?.configured) { googleSetup(); return; }
      if (!desktop?.connectGooglePhotos) throw new Error('Connect Google Photos from the updated desktop app so Google can return authorization securely.');
      const result = await desktop.connectGooglePhotos(); if (!result?.ok) throw new Error(result?.error || 'Google Photos could not start sign-in.');
    }, 'gp-picker-status');
    $('gp-picker-choose').onclick = event => action(event.currentTarget, async () => {
      if (!desktop?.chooseGooglePhotos) throw new Error('Choose photos from the updated desktop app to open Google’s picker in your normal browser.');
      const result = await desktop.chooseGooglePhotos(); if (!result?.ok) throw new Error(result?.error || 'Google Photos could not open a selection.');
    }, 'gp-picker-status');
    $('gp-picker-import').onclick = event => action(event.currentTarget, () => post('/api/google-photos/picker/import'), 'gp-picker-status');
    $('gp-picker-check').onclick = event => action(event.currentTarget, () => post('/api/google-photos/picker/check'), 'gp-picker-status');
    $('gp-picker-stop').onclick = event => action(event.currentTarget, () => post('/api/google-photos/picker/cancel'), 'gp-picker-status');
    $('gp-picker-disconnect').onclick = event => {
      if (!confirm('Disconnect the Google Photos Picker on this PC? This drops any pending selection. Saved photos and automatic timeline import are unchanged.')) return;
      action(event.currentTarget, () => post('/api/google-photos/picker/disconnect'), 'gp-picker-status');
    };
    $('gp-takeout-pick').onclick = event => action(event.currentTarget, async () => {
      if (!desktop?.pickFolder) throw new Error('Paste the extracted folder path above, or use Choose folder in the updated desktop app.');
      const folder = await desktop.pickFolder({ title: 'Choose extracted Google Photos Takeout folder', defaultPath: $('gp-takeout-folder').value || undefined });
      if (folder) $('gp-takeout-folder').value = folder;
    }, 'gp-takeout-status');
    $('gp-takeout-import').onclick = event => action(event.currentTarget, async () => {
      let folder = $('gp-takeout-folder').value.trim();
      if (!folder && desktop?.pickFolder) { folder = await desktop.pickFolder({ title: 'Choose extracted Google Photos Takeout folder' }); if (folder) $('gp-takeout-folder').value = folder; }
      if (!folder) throw new Error('Choose the extracted Google Photos folder first. ZIP files must be extracted before import.');
      // The engine answers as soon as the folder checks out and keeps reading in
      // the background; progress then comes from the state poll.
      note('gp-takeout-status', 'Reading your exported files…');
      await post('/api/google-photos/import-folder', { folder });
    }, 'gp-takeout-status');
    $('gp-takeout-stop').onclick = event => action(event.currentTarget, () => post('/api/google-photos/cancel'), 'gp-takeout-status');
  }

  function setupGmail() {
    const cloud = $('kp-sec') || $('cloud-sec'); if (!cloud) return;
    const host = document.createElement('section'); host.id = 'gmail-sec'; host.className = 'sec'; host.setAttribute('aria-label', 'Gmail attachment import');
    host.innerHTML = `<h3 class="sec-title">Gmail attachments</h3>
      <p class="muted small">Find attachments in Gmail and save their original files in this archive, with sender, subject and date. Google’s read-only Gmail permission lets this app read mail. It cannot send, change or delete messages.</p>
      <p id="gmail-status" role="status" aria-live="polite" class="muted small">Checking Gmail connection…</p><p id="gmail-last" class="muted small"></p>
      <div class="row wrap"><button id="gmail-connect" class="btn primary" type="button">Connect Gmail…</button><button id="gmail-sync" class="btn" type="button">Import attachments</button><button id="gmail-stop" class="btn hidden" type="button">Stop import</button><button id="gmail-retry-skipped" class="btn hidden" type="button">Retry skipped emails</button><button id="gmail-disconnect" class="btn danger" type="button">Disconnect Gmail</button></div>
      <details id="gmail-setup"><summary>Google connection setup · shared Desktop OAuth client</summary>
        <p class="muted small">A real Google Desktop OAuth client is required. This app has no shared client ID. Your Google sign-in opens in your normal browser; your password stays with Google.</p>
        <ol class="muted small"><li>In your Google Cloud project, enable the APIs you use for <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener">Gmail</a>, <a href="https://console.cloud.google.com/apis/library/photospicker.googleapis.com" target="_blank" rel="noopener">Google Photos Picker</a> and <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener">Google Drive</a>.</li><li>Configure the OAuth consent screen. For an <b>External</b> app in <b>Testing</b>, add yourself as a test user. Google expires these permissions <a href="https://developers.google.com/identity/protocols/oauth2#expiration" target="_blank" rel="noopener">after seven days</a>.</li><li>Create a <b>Desktop app</b> client. Save the ID and optional secret once for all three services.</li><li>Connect the services you want. Each has a separate permission. Automatic Photos timeline import uses its own browser sign-in.</li></ol>
        <p class="muted small"><a href="https://developers.google.com/workspace/gmail/api/quickstart/nodejs" target="_blank" rel="noopener">Google’s desktop OAuth setup guide</a></p>
        <label class="lbl" for="gmail-client-id">Desktop OAuth client ID</label><div class="row"><input id="gmail-client-id" class="txt" style="width:100%;min-width:0" placeholder="…apps.googleusercontent.com" autocomplete="off" spellcheck="false"></div>
        <label class="lbl" for="gmail-client-secret">Client secret, if Google provided one</label><div class="row"><input id="gmail-client-secret" class="txt" type="password" style="width:100%;min-width:0" placeholder="Leave blank to keep a saved secret" autocomplete="new-password"></div>
        <div class="row wrap"><button id="gmail-save-client" class="btn" type="button">Save Google client</button><span id="gmail-client-note" class="muted small" role="status"></span></div>
        <p class="muted small">Client secrets and Google tokens are encrypted in Windows storage. They are not saved in browser storage.</p>
      </details>
      <h4 class="sec-title minor">What to import</h4>
      <label class="lbl" for="gmail-query">Gmail search</label><div class="row"><input id="gmail-query" class="txt" style="width:100%;min-width:0" value="has:attachment" placeholder="has:attachment newer_than:1y" maxlength="2000"></div>
      <p class="muted small">Use <code>has:attachment</code> for mail with attachments, or <code>*</code> to check every regular email for embedded images too. Message bodies are never saved.</p>
      <div class="row wrap"><label class="muted small" for="gmail-max-size">Largest attachment (MB) <input id="gmail-max-size" class="num" type="number" min="1" max="100" value="25"></label><label class="muted small" for="gmail-max-messages">Messages per run <input id="gmail-max-messages" class="num" type="number" min="1" max="5000" value="500"></label></div>
      <div class="row wrap"><button id="gmail-save-options" class="btn" type="button">Save Gmail options</button></div>
      <div class="row wrap"><label class="muted small" for="gmail-sync-minutes">Check for new mail <select id="gmail-sync-minutes" class="txt" disabled><option value="0">Only when I click</option><option value="15">Every 15 minutes</option><option value="60">Hourly</option><option value="360">Every 6 hours</option><option value="1440">Daily</option></select></label></div>
      <p id="gmail-options-note" class="muted small" role="status"></p><p id="gmail-count" class="muted small"></p>`;
    cloud.before(host);
    const view = document.createElement('button');
    view.type = 'button'; view.className = 'btn small'; view.textContent = 'View Gmail files';
    view.onclick = () => showFiles('gmail');
    $('gmail-sync').after(view);
    $('gmail-status').after($('gmail-count'));
    for (const id of ['gmail-query', 'gmail-max-size', 'gmail-max-messages']) $(id).addEventListener('input', () => { gmailDirty = true; note('gmail-options-note', 'Options changed — choose Save Gmail options.', false, true); });
    const schedule = $('gmail-sync-minutes');
    schedule.onchange = () => action(schedule, async () => {
      const minutes = Number(schedule.value);
      try {
        await post('/api/settings', { gmailEnabled: minutes > 0, gmailSyncMinutes: minutes });
        schedule.dataset.saved = String(minutes);
        note('gmail-options-note', gmailDirty ? 'Schedule saved. Choose Save Gmail options to apply your other changes.' : 'Gmail schedule saved.', false, true);
      } catch (error) {
        schedule.value = schedule.dataset.saved;
        throw error;
      }
    }, 'gmail-options-note');
    $('gmail-save-client').onclick = event => action(event.currentTarget, async () => {
      if (!desktop?.configureGmail) throw new Error('Save the Google client in the updated Windows desktop app.');
      const clientId = $('gmail-client-id').value.trim(), clientSecret = $('gmail-client-secret').value.trim();
      if (!clientId) throw new Error('Paste your Google Desktop OAuth client ID first.');
      const options = { clientId, ...(clientSecret ? { clientSecret } : {}) };
      let result = await desktop.configureGmail(options);
      if (Array.isArray(result?.confirm)) {
        if (!confirm('Changing the shared Google client signs you out of ' + result.confirm.join(', ') + '. Files already in your Library stay saved. Continue?')) return;
        result = await desktop.configureGmail({ ...options, replace: true });
      }
      if (!result?.ok) throw new Error(result?.error || 'Could not save the Google client.');
      $('gmail-client-secret').value = '';
      note('gmail-client-note', result.warning || (result.changed ? 'Google client saved. Connect the services you use.' : 'Google client saved. Existing sign-ins were kept.'), !!result.warning, true);
    }, 'gmail-client-note');
    $('gmail-connect').onclick = event => action(event.currentTarget, async () => {
      if (!desktop?.connectGmail) throw new Error('Connect Gmail from the updated desktop app so Google can return sign-in securely.');
      if (gmailDirty) await saveGmailOptions();
      const result = await desktop.connectGmail();
      if (!result?.ok) throw new Error(result?.error || 'Could not start Google sign-in.');
      note('gmail-status', 'Complete Google sign-in in your normal browser.');
    }, 'gmail-status');
    $('gmail-sync').onclick = event => action(event.currentTarget, async () => {
      if (gmailDirty) await saveGmailOptions();
      return post('/api/gmail/sync');
    }, 'gmail-status');
    $('gmail-stop').onclick = event => action(event.currentTarget, () => post('/api/gmail/cancel'), 'gmail-status');
    // Emails that failed on every try are set aside so the rest can be read;
    // this queues them once more.
    $('gmail-retry-skipped').onclick = event => action(event.currentTarget, () => post('/api/gmail/retry-skipped'), 'gmail-status');
    $('gmail-disconnect').onclick = event => {
      if (!confirm('Disconnect Gmail on this PC? The attachments already saved stay. To import again you would sign in with Google again.')) return;
      action(event.currentTarget, () => post('/api/gmail/disconnect'), 'gmail-status');
    };
    $('gmail-save-options').onclick = event => action(event.currentTarget, saveGmailOptions, 'gmail-options-note');
  }

  async function saveGmailOptions() {
    const body = { gmailQuery: $('gmail-query').value.trim(), gmailMaxAttachmentMB: Number($('gmail-max-size').value), gmailMaxMessagesPerSync: Number($('gmail-max-messages').value) };
    if (!body.gmailQuery) throw new Error('Enter a Gmail search, such as has:attachment.');
    if (body.gmailQuery.length > 2000) throw new Error('Shorten the Gmail search to 2,000 characters or fewer.');
    if (!Number.isInteger(body.gmailMaxAttachmentMB) || body.gmailMaxAttachmentMB < 1 || body.gmailMaxAttachmentMB > 100 || !Number.isInteger(body.gmailMaxMessagesPerSync) || body.gmailMaxMessagesPerSync < 1 || body.gmailMaxMessagesPerSync > 5000) throw new Error('Use 1 - 100 MB and 1 - 5,000 messages per run.');
    // requestJson throws when the engine refused a key; the others were saved.
    try { await post('/api/settings', body); }
    catch (error) { throw new Error(/not saved: .*gmail/i.test(error.message) ? 'One Gmail option was not accepted; the other options were saved. Check the limits and try again.' : error.message); }
    gmailDirty = false; note('gmail-options-note', 'Gmail options saved.', false, true);
  }

  function renderPhotos(state) {
    if (!$('gp-takeout-status')) return;
    const run = state.lastTakeoutRun, progress = state.progress || {};
    if (state.busy && progress.phase === 'takeout') note('gp-takeout-status', `${state.stopping ? 'Stopping…' : 'Reading export…'} ${progress.found || 0} found · ${progress.saved || 0} saved · ${progress.skipped || 0} already saved · ${progress.failed || 0} failed`);
    else if (state.busy) note('gp-takeout-status', state.status === 'connecting' ? 'Experimental browser sign-in is open. Google may reject it; Takeout import does not need it.' : 'An experimental browser import is running.');
    else if (run?.firstError) note('gp-takeout-status', run.firstError, true);
    else if (run?.method === 'takeout') note('gp-takeout-status', run.cancelled ? 'Import stopped. Saved files were kept; import this folder again to continue.' : run.complete ? 'Export imported. Choose another exported folder whenever you want to add more.' : 'Export import incomplete. Retry to add the remaining files.');
    else note('gp-takeout-status', state.hasSavedSession && !state.connectionVerified ? 'A browser session is saved, but its connection has not been verified. Importing a Takeout export does not need that session.' : 'Ready to import your extracted Google Photos export.');
    const bits = run ? [`${run.method === 'takeout' ? 'Export' : 'Browser'} import: ${run.saved || 0} saved · ${run.skipped || 0} already saved · ${run.failed || 0} failed`, date(run.finishedAt || run.at)] : [];
    // Files the import could not read are named, so the owner can find them.
    const issues = run?.method === 'takeout' && Array.isArray(run.issues) ? run.issues : [];
    if (issues.length) bits.push(`${issues.length === 1 ? 'This file' : 'These files'} could not be read: ${issues.slice(0, 5).map(issue => issue.name || issue).join(', ')}${issues.length > 5 ? ` and ${issues.length - 5} more` : ''}`);
    note('gp-takeout-last', bits.filter(Boolean).join(' · '));
    for (const id of ['gp-takeout-pick', 'gp-takeout-import']) $(id).disabled = !!state.busy || !!latestPicker?.busy || $(id).dataset.working === 'true';
    $('gp-takeout-stop').classList.toggle('hidden', !state.busy); $('gp-takeout-stop').disabled = !!state.stopping;
    $('gp-takeout-stop').textContent = state.status === 'connecting' ? 'Cancel sign-in' : 'Stop import';
    if (run?.finishedAt && !state.busy && run.finishedAt !== lastPhotosImport) { lastPhotosImport = run.finishedAt; if (run.saved) fillSourceWhere(); }
  }

  function renderPicker(state, legacy = {}) {
    latestPicker = state; if (!$('gp-picker-status')) return;
    const session = state.session, run = state.lastRun, progress = state.progress || {};
    const text = state.lastError && !state.busy ? state.lastError : state.status === 'connecting' ? 'Complete Google Photos authorization in your normal browser.'
      : state.busy && state.status === 'scanning' ? `${state.stopping ? 'Stopping…' : 'Importing selection…'} ${progress.processed || 0} / ${progress.selected || 0} checked · ${progress.saved || 0} saved · ${progress.skipped || 0} already saved · ${progress.failed || 0} failed`
      : session?.ready ? 'Your Google Photos selection is ready. Choose Import selection.' : session ? 'Choose your photos in the Google Photos browser tab and press Done there. This app will check for your completed selection.'
        : state.linked ? (state.connectionVerified ? 'Picker verified. Choose photos to start an import.' : 'Picker sign-in saved. Choose photos to check access.') : !state.configured ? 'Setup required: add a Google Desktop OAuth client below and enable Google Photos Picker API.' : 'Google client saved. Connect Google Photos to allow access to the photos you select.';
    note('gp-picker-status', text, !!state.lastError && !state.busy);
    $('gp-picker-connect').textContent = !state.configured ? 'Set up Google connection' : state.needsReconnect ? 'Reconnect Picker…' : state.linked ? 'Switch Picker account…' : 'Connect Picker…';
    $('gp-picker-connect').classList.toggle('primary', !state.linked);
    $('gp-picker-choose').classList.toggle('primary', !!state.linked && !session);
    $('gp-picker-import').classList.toggle('primary', !!session?.ready && !!state.linked);
    for (const id of ['gp-picker-connect', 'gp-picker-choose', 'gp-picker-import', 'gp-picker-disconnect']) $(id).disabled = !!state.busy || !!legacy.busy || $(id).dataset.working === 'true';
    $('gp-picker-connect').disabled ||= !!session;
    $('gp-picker-choose').disabled ||= !state.linked || !!session;
    $('gp-picker-import').disabled ||= !state.linked || !session?.ready;
    $('gp-picker-disconnect').disabled ||= !(state.linked || state.hasSavedConnection);
    $('gp-picker-stop').classList.toggle('hidden', !(state.busy || session)); $('gp-picker-stop').disabled = !!state.stopping;
    $('gp-picker-stop').textContent = state.status === 'connecting' ? 'Cancel sign-in' : state.status === 'scanning' ? 'Stop import' : 'Cancel selection';
    $('gp-picker-check').classList.toggle('hidden', !session || session.ready); $('gp-picker-check').disabled = !state.linked || !!state.busy || !!legacy.busy;
    note('gp-picker-last', run ? `${run.saved || 0} saved · ${run.duplicates || 0} duplicate files · ${run.failed || 0} failed · ${date(run.finishedAt || run.at)}${run.cancelled ? ' · stopped, completed files kept' : ''}` : 'No Google Photos Picker import completed yet.');
    if (run?.finishedAt && !state.busy && run.finishedAt !== lastPickerImport) { lastPickerImport = run.finishedAt; if (run.saved) fillSourceWhere(); }
  }

  function renderGmail(state) {
    if (!$('gmail-status')) return;
    const progress = state.progress || {}, run = state.lastRun;
    const saved = stats => Math.max(0,(stats.saved || 0) - (stats.held || 0));
    const held = stats => (stats.review || (stats.held && !stats.autoSkipped) ? ' · ' + (stats.review || stats.held) + ' for review' : '') +
      (stats.autoSkipped ? ' · ' + stats.autoSkipped + ' filtered' : '');
    let text = state.busy ? state.status === 'connecting' ? 'Complete Google sign-in in your normal browser.' : `${state.stopping ? 'Stopping…' : 'Importing…'} ${progress.messages || 0} messages checked · ${saved(progress)} saved${held(progress)} · ${progress.duplicates || 0} duplicate files · ${progress.failed || 0} failed${progress.currentFile ? ' · ' + progress.currentFile : ''}`
      : state.lastError ? state.lastError : state.linked ? `${state.connectionVerified ? 'Connected' : 'Sign-in saved, awaiting verification'}${state.account ? ' as ' + state.account : ''}. Read-only access.` : !state.configured ? 'Setup required: add your Google Desktop OAuth client, then connect Gmail.' : 'Google client saved. Choose Connect Gmail to grant read-only access.';
    note('gmail-status', text, !!state.lastError && !state.busy);
    const last = run ? `${saved(run)} saved to Library${held(run)} · ${run.duplicates || 0} duplicates · ${run.skipped || 0} skipped · ${run.failed || 0} failed · ${date(run.finishedAt || run.at)}${run.cancelled ? ' · stopped, completed files kept' : run.complete === false ? ' · incomplete' : ''}` : 'No attachment import completed yet.';
    const skippedEmails = Number(state.skippedEmails) || 0;
    note('gmail-last', last + (state.nextScanAt && !state.busy ? ' · next import ' + date(state.nextScanAt) : '') + (skippedEmails ? ` · ${skippedEmails.toLocaleString()} ${skippedEmails === 1 ? 'email was' : 'emails were'} skipped after failing on every try` : ''));
    $('gmail-retry-skipped').classList.toggle('hidden', !skippedEmails);
    $('gmail-retry-skipped').disabled = !!state.busy || !state.linked || $('gmail-retry-skipped').dataset.working === 'true';
    $('gmail-connect').textContent = state.needsReconnect ? 'Reconnect Gmail…' : state.linked ? 'Switch Gmail account…' : 'Connect Gmail…';
    $('gmail-connect').classList.toggle('primary', !state.linked);
    $('gmail-sync').classList.toggle('primary', !!state.linked);
    $('gmail-connect').disabled = !!state.busy || !state.configured || $('gmail-connect').dataset.working === 'true';
    $('gmail-sync').disabled = !!state.busy || !state.linked || $('gmail-sync').dataset.working === 'true';
    $('gmail-disconnect').disabled = !!state.busy || !(state.linked || state.hasSavedConnection) || $('gmail-disconnect').dataset.working === 'true';
    $('gmail-stop').classList.toggle('hidden', !state.busy); $('gmail-stop').disabled = !!state.stopping;
    $('gmail-stop').textContent = state.status === 'connecting' ? 'Cancel sign-in' : 'Stop import';
    // Once per visit, so that it can be closed again.
    if (!state.configured && !setupShown) { setupShown = true; $('gmail-setup').open = true; }
    if (run?.finishedAt && !state.busy && run.finishedAt !== lastGmailImport) { lastGmailImport = run.finishedAt; if (run.saved) { fillSourceWhere(); refreshCounts(); } }
  }

  async function refreshCounts() {
    try { const summary = await requestJson('/api/sources/summary'); const count = summary.gmail?.count || 0; note('gmail-count', `${count.toLocaleString()} saved attachments · ${(summary.gmail?.images || 0).toLocaleString()} image${summary.gmail?.images === 1 ? '' : 's'}${summary.gmail?.shared ? ' · ' + summary.gmail.shared + ' also found elsewhere' : ''}`); } catch (_) {}
  }
  async function loadOptions() {
    if (!$('gmail-query')) return;
    try {
      const value = (await requestJson('/api/settings')).settings;
      if (!gmailDirty) {
        $('gmail-query').value = value.gmailQuery || 'has:attachment';
        $('gmail-max-size').value = value.gmailMaxAttachmentMB || 25; $('gmail-max-messages').value = value.gmailMaxMessagesPerSync || 500;
      }
      const minutes = String(value.gmailEnabled ? value.gmailSyncMinutes || 0 : 0), select = $('gmail-sync-minutes');
      if (!select.dataset.working) {
        if (![...select.options].some(option => option.value === minutes)) select.add(new Option('Every ' + minutes + ' minutes', minutes));
        select.value = select.dataset.saved = minutes;
        select.disabled = false;
      }
      if (document.activeElement !== $('gmail-client-id')) $('gmail-client-id').value = value.gmailClientId || '';
      if (value.gmailSecretStored) note('gmail-client-note', 'A client secret is stored securely. Leave the secret blank to keep it.');
    } catch (error) { note('gmail-options-note', 'Could not load Gmail options: ' + error.message, true); }
  }
  async function refresh() {
    if (refreshing || document.hidden) return;
    refreshing = true;
    try {
      const results = await Promise.allSettled([requestJson('/api/google-photos/state'), requestJson('/api/gmail/state'), requestJson('/api/google-photos/picker/state'), ...Object.keys(drives).map(refreshDrive)]);
      if (results[2].status === 'fulfilled') {
        let picker = results[2].value;
        if (picker.status === 'choosing' && picker.linked && picker.session && !picker.session.ready && !picker.busy && !(results[0].status === 'fulfilled' && results[0].value.busy) && Date.now() >= (picker.session.nextCheckAt || 0)) {
          try { const checked = await post('/api/google-photos/picker/check'); if (checked.ok) picker = await requestJson('/api/google-photos/picker/state'); } catch (_) {}
        }
        renderPicker(picker, results[0].status === 'fulfilled' ? results[0].value : {});
      } else note('gp-picker-status', 'Google Photos Picker status is unavailable. Update and restart the desktop app.', true);
      if (results[0].status === 'fulfilled') renderPhotos(results[0].value); else note('gp-takeout-status', 'Google Photos import status is unavailable. Retry after restarting the app.', true);
      if (results[1].status === 'fulfilled') renderGmail(results[1].value); else note('gmail-status', 'Gmail status is unavailable. Update and restart the desktop app.', true);
    } finally { refreshing = false; }
  }
  function start() { if (active) return; active = true; setupShown = false; loadOptions(); refreshCounts(); refresh(); timer = setInterval(() => { if (active) refresh(); }, 2500); }
  function stop() { active = false; clearInterval(timer); timer = null; if ($('gmail-client-secret')) $('gmail-client-secret').value = ''; }
  const drives = {
    pcloud: ['pCloud', 'Choose the mounted pCloud drive to include existing files and new arrivals. WhatsBackUp skips its backup folder and keeps the originals in place.'],
    googledrive: ['Google Drive', 'Connect for read-only access to downloadable files, including shared files. Docs, Sheets and Slides are saved as Office files. Or choose a synced folder.'],
    dropbox: ['Dropbox', 'Connect for read-only access to files in Dropbox, or choose a synced folder on this PC.'],
    photofolder: ['Photo folder', 'Choose a folder where your phone or sync app saves photos and videos. New arrivals appear under Google Photos in the Library.'],
  };
  function showFiles(key) {
    if (!closeSettings()) return;
    resetLibraryFilters(key === 'photofolder' ? 'googlephotos' : key);
    setView('media');
  }
  function setupDrives() {
    for (const [key, [title, detail]] of Object.entries(drives)) {
      const host = document.createElement('section');
      host.id = key + '-sec';
      host.className = 'sec drive-import';
      const base = '/api/drives/' + key;
      const remote = ['googledrive', 'dropbox'].includes(key);
      const button = (action, text, style = '') => '<button class="btn ' + style + '" type="button" data-drive="' + action + '">' + text + '</button>';
      host.innerHTML = '<h3 class="sec-title">' + title + '</h3><p class="muted small">' + detail + '</p>'
        + '<p role="status" id="' + key + '-state"></p><p class="muted small" id="' + key + '-run"></p>'
        + '<div class="row wrap">'
        + (remote ? button('connect', 'Connect ' + title + '…', 'primary') : '')
        + button('folder', remote ? 'Use synced folder…' : 'Choose folder…', remote ? '' : 'primary')
        + button('sync','Import now','hidden') + button('cancel','Stop import','hidden')
        + button('show','View in Library') + button('disconnect','Disconnect','danger hidden') + '</div>'
        + '<div class="row wrap"><label class="muted small">Check for new files <select class="txt" id="' + key + '-interval">'
        + [[0,'Only when I click'],[5,'Every 5 minutes'],[15,'Every 15 minutes'],[30,'Every 30 minutes'],[60,'Hourly'],[360,'Every 6 hours'],[1440,'Daily']].map(([v,t]) => '<option value="' + v + '">' + t + '</option>').join('')
        + '</select></label></div>'
        + (key === 'dropbox' ? '<details><summary>Set up a Dropbox app key</summary><p class="muted small">For a direct connection, create a Full Dropbox app with account_info.read, files.metadata.read and files.content.read. Allow public clients and add the exact redirect <code>http://localhost:53683/oauth2callback</code>.</p><div class="row wrap"><label class="muted small">App key <input id="dropbox-key" class="txt" autocomplete="off" spellcheck="false"></label>' + button('save','Save app key') + '</div></details>' : '')
        + (key === 'googledrive' ? '<p class="muted small">Enable the Google Drive API for your Google client. ' + button('setup','Google connection setup','small') + '</p>' : '');
      if (key === 'photofolder') $('gp-sec').after(host);
      else $('kp-sec').before(host);
      const interval = $(key + '-interval');
      const save = (el, options) => action(el, () => post(base + '/options', options), key + '-state');
      interval.onchange = () => save(interval, {minutes:Number(interval.value)});
      host.onclick = event => {
        const el = event.target.closest('[data-drive]');
        if (!el) return;
        const command = el.dataset.drive;
        if (command === 'show') return showFiles(key);
        if (command === 'setup') return $('gp-picker-setup').click();
        if (command === 'save') return save(el, {appKey:$('dropbox-key').value.trim()});
        if (command === 'disconnect' && !confirm('Stop importing from ' + title + '? All saved files stay in your Library.')) return;
        action(el, async () => {
          if (command === 'connect' || command === 'folder') {
            if (!desktop?.watchFolder || !desktop?.connectDrive) throw Error('Open the updated Windows app to connect this source.');
            if (command === 'connect') return desktop.connectDrive(key);
            return desktop.watchFolder(key);
          }
          return post(base + '/' + command);
        }, key + '-state');
      };
    }
  }
  async function refreshDrive(key) {
    const section = $(key + '-sec');
    if (!section) return;
    try {
      const s = await requestJson('/api/drives/' + key + '/state');
      const interval = $(key + '-interval');
      if (!interval.disabled && document.activeElement !== interval) interval.value = String(s.syncMinutes);
      const busy = s.busy, signIn = s.status === 'connecting', run = s.progress || s.lastRun;
      const remote = !s.folder && (s.linked || s.needsReconnect);
      const label = signIn ? 'Finish sign-in in your browser.' : busy ? (s.stopping ? 'Stopping…' : 'Importing…')
        : s.lastError || s.folder || s.account || (key === 'dropbox' && !s.configured ? 'Direct connection needs an app key.' : 'Ready to set up');
      note(key + '-state', label, !!s.lastError && !busy);
      const details = run ? [run.total.toLocaleString() + ' checked', run.saved + ' saved', run.duplicates + (run.duplicates === 1 ? ' duplicate' : ' duplicates'), run.unchanged + ' unchanged'] : [];
      if (run?.autoSkipped) details.push(run.autoSkipped + ' filtered');
      if (run?.held) details.push(run.held + ' for review');
      if (run?.skipped) details.push(run.skipped + ' skipped');
      if (run?.failed) details.push(run.failed + ' failed');
      if (run?.cancelled) details.push('Stopped');
      if (run?.finishedAt) details.push(date(run.finishedAt));
      if (s.nextScanAt) details.push('Next check ' + date(s.nextScanAt));
      note(key + '-run', details.join(' · '));
      const set = (name, visible, disabled, text) => {
        const el = section.querySelector('[data-drive="' + name + '"]');
        if (!el) return;
        el.classList.toggle('hidden', !visible);
        el.disabled = !!disabled || !!el.dataset.working;
        if (text) el.textContent = text;
      };
      set('connect', !s.folder && !s.linked && !busy, !s.configured, (s.needsReconnect ? 'Reconnect ' : 'Connect ') + drives[key][0] + '…');
      set('folder', !remote && !busy, false, s.folder ? 'Change folder…' : '');
      set('sync', s.linked && !busy, false);
      set('cancel', busy, s.stopping, signIn ? 'Cancel sign-in' : 'Stop import');
      set('disconnect', (remote || s.folder) && !busy, false);
      set('save', !remote, busy);
      if (!interval.dataset.working) interval.disabled = busy;
    } catch (e) { note(key + '-state', 'Could not check this source. ' + e.message, true); }
  }
  setupPhotos(); setupGmail(); setupDrives();
  const shortcuts=document.createElement('nav');shortcuts.className='source-shortcuts row wrap';shortcuts.setAttribute('aria-label','Jump to a source');
  const sections = new Map([
    ['WhatsApp', 'conn-status'], ['ChatGPT', 'cgpt-sec'], ['Gemini', 'gem-sec'],
    ['Google Photos', 'gp-sec'], ['Photo folder', 'photofolder-sec'], ['Gmail', 'gmail-sec'],
    ['pCloud', 'pcloud-sec'], ['Google Drive','googledrive-sec'], ['Dropbox','dropbox-sec'],
    ['Phone', 'kp-sec'], ['Cloud folder', 'cloud-sec'],
  ]);
  function jumpTo(name) {
    if (name === 'Cloud folder' || name === 'Media folder') $('settab-storage').click();
    const target = $(name === 'Media folder' ? 'set-mediaRoot' : sections.get(name))?.closest('.sec');
    if (!target) return;
    // Home and the shortcut bar both lead to the same section. Give the
    // heading focus so Tab goes straight to that source's first control.
    const heading = target.querySelector('.sec-title');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    target.style.scrollMarginTop = (shortcuts.offsetHeight + 10) + 'px';
    target.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
  for (const name of sections.keys()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn small';
    button.dataset.sourceName = name;
    button.textContent = name;
    button.onclick = () => jumpTo(name);
    shortcuts.append(button);
  }
  document.querySelector('[data-pane="connection"]')?.prepend(shortcuts);
  const checkButton = $('check-sources');
  if (checkButton) checkButton.onclick = () => action(checkButton, async () => {
    const results = $('source-check-results');
    results.replaceChildren();
    note('source-check-status', 'Checking saved connections and folders…');
    const targets = { whatsapp:'WhatsApp', chatgpt:'ChatGPT', gemini:'Gemini', google:'Google Photos',
      photofolder:'Photo folder', gmail:'Gmail', pcloudsource:'pCloud', googledrive:'Google Drive',
      dropbox:'Dropbox', keyphone:'Phone', local:'Media folder', pcloud:'Cloud folder' };
    const sharing = desktop?.pcloudLinks && window.CloudSharing?.setup;
    const [data, account] = await Promise.all([
      post('/api/find/verify', { ids: Object.keys(targets) }),
      sharing ? desktop.pcloudLinks('check').catch(() => null) : null,
    ]);
    // A mounted pCloud folder and the separate sharing account can each
    // work independently. Never report a sign-in from a drive letter.
    if (sharing) data.services.push({ id:'sharing', name:'pCloud sharing',
      label: account?.connected && account.verified ? 'Sign-in verified'
        : account?.connected === false && !account.error ? 'Not connected' : 'Unverified',
      detail:'Used for sharing links and verifying online copies.' });
    for (const s of data.services) {
      const row = document.createElement('div');
      row.className = 'row wrap';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn small';
      button.textContent = s.id === 'pcloudsource' ? 'pCloud imports' : s.name;
      button.onclick = s.id === 'sharing' ? () => window.CloudSharing.setup() : () => jumpTo(targets[s.id]);
      const info = document.createElement('span');
      info.textContent = s.label + ' · ' + s.detail;
      if (s.state === 'offline') info.className = 'bad-text';
      row.append(button, info);
      results.append(row);
    }
    note('source-check-status', 'Checked ' + date(data.checkedAt) + '. Choose a source to open its settings.');
  }, 'source-check-status');
  if (typeof SourceCards !== 'undefined') SourceCards.push({ start, stop, refresh });
  return { start, stop, refresh, jumpTo };
})();
