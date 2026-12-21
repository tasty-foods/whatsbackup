'use strict';
(() => {
  if (!window.desktop?.spacePass || !window.CloudSharing?.setup) return;
  const get = name => document.getElementById('space-' + name);
  const panel = document.createElement('dialog');
  panel.className = 'wb-action-dialog';
  panel.setAttribute('aria-labelledby','space-title');
  panel.innerHTML = '<header><h2 id="space-title">Save PC space</h2><button class="btn small" id="space-close">Close</button></header>' +
    '<p id="space-note" role="status"></p><progress id="space-meter" aria-label="PC copy check"></progress>' +
    '<div id="space-info"><p>Keep the last seven days on this PC. Check older copies against pCloud, save previews and move verified PC copies to the Windows Recycle Bin.</p>' +
    '<p>Search and cached previews stay available. You’ll need pCloud to open the originals. Files in the Recycle Bin still use disk space.</p></div>' +
    '<footer id="space-footer"><button class="btn" id="space-cancel">Cancel</button><button class="btn primary" id="space-approve">Move verified copies to Recycle Bin</button>' +
    '<button class="btn" id="space-stop">Stop after this file</button><button class="btn primary" id="space-link">Connect pCloud</button></footer>';
  document.body.append(panel);
  const size = n => n >= 1e9 ? (n/1e9).toFixed(1) + ' GB' : Math.ceil(n / 1e6) + ' MB';
  let timer, epoch = 0, running = false;
  const call = (action,token) => window.desktop.spacePass(action,token);
  async function step(action) {
    const serial = ++epoch;
    clearTimeout(timer);
    get('footer').hidden = get('info').hidden = true;
    if (action === 'start') running = true;
    get('close').disabled = running;
    let result;
    try {
      result = await call(action, get('approve').dataset.token);
      if (action === 'status' && result.phase !== 'running' && result.phase !== 'planning' && !running)
        result = await call('plan');
    } catch (_) { result = {error:'Check your connection and review the list again.'}; }
    if (serial !== epoch || !panel.open) return;
    const {phase, count = 0, bytes = 0, checked = 0, moved = 0, skipped = 0, error} = result;
    const ready = phase === 'ready' && count > 0;
    running = phase === 'running';
    get('close').disabled = running;
    get('footer').hidden = !(ready || running || phase === 'connect');
    get('approve').hidden = get('info').hidden = get('cancel').hidden = !ready;
    get('approve').dataset.token = result.token || '';
    get('stop').hidden = !running;
    get('link').hidden = phase !== 'connect';
    get('meter').hidden = !running && phase !== 'planning';
    let text = '';
    if (phase === 'planning') text = 'Finding older PC copies…';
    if (phase === 'connect') text = 'Connect pCloud to verify originals directly with the server.';
    if (phase === 'ready') text = count ? count.toLocaleString() + ' PC copies to check · Up to ' + size(bytes) : 'No eligible PC copies older than seven days.';
    if (running) {
      get('meter').max = count;
      get('meter').value = checked;
      text = 'Checking files · ' + checked.toLocaleString() + ' of ' + count.toLocaleString() + ' · ' + moved + ' moved';
    }
    if (phase === 'stopped' || phase === 'done')
      text = (phase === 'stopped' ? 'Stopped. ' : '') + moved + ' moved to the Recycle Bin · ' + size(result.released || 0) + ' · ' + skipped + ' skipped.';
    get('note').textContent = [text,error].filter(Boolean).join(' ');
    if (running || phase === 'planning') timer = setTimeout(() => step('status'), 1400);
  }
  get('tools').hidden = false;
  get('account').onclick = () => window.CloudSharing.setup();
  get('review').onclick = () => {
    get('note').textContent = 'Checking older PC copies…';
    get('meter').hidden = false;
    get('meter').removeAttribute('value');
    get('stop').disabled = false;
    panel.showModal();
    step('status');
  };
  get('link').onclick = () => { panel.close(); window.CloudSharing.setup(); };
  get('approve').onclick = () => step('start');
  get('stop').onclick = () => { get('stop').disabled = true; step('stop'); };
  get('close').onclick = get('cancel').onclick = () => panel.close();
  panel.oncancel = e => { if (running) e.preventDefault(); };
  panel.onclose = () => { epoch++; clearTimeout(timer); delete get('approve').dataset.token; };
})();
