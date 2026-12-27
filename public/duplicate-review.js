'use strict';
(() => {
  const home = document.getElementById('home-duplicates');
  const head = document.getElementById('cl-duplicates');
  if (!home || !head) return;
  const imports = document.createElement('div');
  imports.hidden = true;
  imports.className = 'dup-offer';
  home.after(imports);
  const here = document.createElement('div');
  here.hidden = true;
  here.className = 'dup-offer';
  head.after(here);
  const dialog = document.createElement('dialog');
  dialog.className = 'wb-action-dialog';
  dialog.setAttribute('aria-labelledby', 'dup-title');
  dialog.innerHTML = '<header><h2 id="dup-title">Identical files</h2><button class="btn small" id="dup-close">Cancel</button></header>' +
    '<p id="dup-summary"></p><div id="dup-list"></div><small id="dup-limits"></small>' +
    '<p id="dup-info">One original stays. Extra copies on this PC and in your cloud folder move to <b>Trash</b>. Their chat attachments are hidden until you restore them.</p>' +
    '<footer><button class="btn" id="dup-review">Review individually</button><button class="btn primary" id="dup-confirm">Move to Trash</button></footer>' +
    '<div id="dup-status" role="status"></div>';
  document.body.append(dialog);
  const el = id => document.getElementById('dup-' + id);
  const endpoint = '/api/cleanup/ready';
  const node = (tag, text) => { const n = document.createElement(tag); n.textContent = text; return n; };
  const count = n => n.toLocaleString() + (n === 1 ? ' extra copy' : ' extra copies');
  const bytes = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB';
  let reading = false, saving = false, shown, last;
  function paint(host, result) {
    const eligible = result.count && result.token && !result.stale && !result.busy && !result.running && !result.cloudOffline;
    host.hidden = !eligible;
    host.replaceChildren();
    if (!eligible) return;
    const text = node('span', count(result.count) + ' · ' + bytes(result.bytes));
    const review = node('button', 'Review duplicates');
    review.className = 'btn small';
    review.onclick = () => open(result);
    host.append(text, review);
  }
  function open(result) {
    shown = result;
    el('list').replaceChildren();
    el('summary').textContent = count(result.count) + ' · ' + bytes(result.bytes) + ' · Exact matches only';
    for (const group of result.groups) {
      const row = document.createElement('article');
      const {keeper, items} = group;
      if (['image','sticker','video'].includes(keeper.kind)) {
        const img = document.createElement('img');
        img.alt = ''; img.loading = 'lazy'; img.src = '/api/thumbnail/' + encodeURIComponent(keeper.id);
        row.append(img);
      }
      const info = document.createElement('div');
      info.append(node('strong', keeper.chat || keeper.source), node('div', 'Keep · ' + keeper.filename));
      for (const item of items) info.append(node('small', 'Move to Trash · ' + item.filename));
      row.append(info);
      el('list').append(row);
    }
    el('limits').textContent = result.truncated ? 'Sample shown. Confirmation applies to all ' + count(result.count) + '.' : '';
    el('confirm').textContent = 'Move ' + result.count.toLocaleString() + ' to Trash';
    el('confirm').disabled = false;
    el('status').textContent = '';
    dialog.showModal();
  }
  async function refresh() {
    if (saving || reading || !['overview','cleanup'].includes(currentView)) return;
    reading = true;
    let result;
    try { result = await requestJson(endpoint); } catch (_) { result = {}; }
    finally { reading = false; }
    if (imports.dataset.count !== String(result.importReview)) {
      imports.dataset.count = String(result.importReview);
      imports.hidden = !result.importReview;
      imports.replaceChildren();
      if (result.importReview) {
        const button = node('button', 'Review imports');
        button.className = 'btn small';
        button.onclick = () => window.CleanupView.openReview();
        imports.append(node('span', result.importReview.toLocaleString() +
          (result.importReview === 1 ? ' file to review' : ' files to review')), button);
      }
    }
    if (last && last === result.token) return;
    last = result.token;
    for (const host of [home, here]) paint(host, result);
  }
  el('close').onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  el('review').onclick = () => { dialog.close(); window.CleanupView.openAfter(); };
  el('confirm').onclick = async event => {
    if (!event.isTrusted || saving || !shown?.token) return;
    saving = true;
    el('confirm').disabled = el('close').disabled = el('review').disabled = true;
    el('status').textContent = 'Rechecking originals and copies…';
    try {
      const result = await requestJson(endpoint, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({token:shown.token})});
      if (!result.ok && !result.moved) throw new Error(result.error || 'Review the latest scan and try again.');
      dialog.close();
      window.Workspace?.toast(result.moved + ' moved to Trash' + (result.skipped ? ' · ' + result.skipped + ' skipped' : '') + '. Restore in Clean up → Trash.');
      document.getElementById('cl-refresh').click();
      loadItems(true);
    } catch (e) {
      el('status').textContent = e.message || 'Could not finish. Check Clean up before trying again.';
    } finally {
      saving = false;
      el('close').disabled = el('review').disabled = false;
      last = null;
      refresh();
    }
  };
  new MutationObserver(refresh).observe(document.body, {attributes:true, attributeFilter:['data-view']});
  pollWhenVisible(refresh, 25000);
  refresh();
})();
