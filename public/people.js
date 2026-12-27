'use strict';
(() => {
  const dialog = document.getElementById('people');
  const el = id => document.getElementById('people-' + id);
  const button = act => dialog.querySelector('[data-act="' + act + '"]');
  const thumb = id => '/api/thumbnail/' + encodeURIComponent(id);
  let id, filter, name, offset, editing, timer, seq = 0;

  async function api(action, body = {}) {
    const response = await fetch('/api/people/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not update People.');
    return data;
  }
  function error(e) {
    el('error').textContent = e.message;
    el('error').hidden = false;
    el('scroll').scrollTop = 0;
  }
  function show(section) {
    clearTimeout(timer);
    seq++;
    for (const part of ['intro', 'browser', 'editor', 'confirm']) el(part).hidden = part !== section;
    el('error').hidden = true;
    el('scroll').scrollTop = 0;
  }
  function progress(data) {
    const label = data.failed ? 'Scanner stopped. Retry to continue.' : !data.enabled ? 'Paused' :
      data.running ? 'Scanning photos' : 'Watching for new photos';
    el('progress').textContent = label + (data.total ? ' · ' + data.scanned + ' of ' + data.total + ' scanned' : '') +
      (data.skipped ? ' · ' + data.skipped + ' unavailable' : '');
    el('pause').hidden = !data.enabled;
    el('start').hidden = data.running || (data.enabled && !data.failed && !data.skipped);
    el('start').textContent = data.enabled ? 'Retry scan' : 'Resume scan';
  }
  function tile(face) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'people-tile';
    const crop = document.createElement('span'), image = document.createElement('img');
    image.alt = '';
    image.src = thumb(face.id);
    if (face.box) {
      const [x, y, w, h] = face.box;
      const width = 72 / w, height = 72 / h;
      Object.assign(image.style, { width: width + '%', height: height + '%', left: (50 - x * width) + '%', top: (50 - y * height) + '%' });
    }
    crop.append(image);
    const label = document.createElement('b');
    label.textContent = face.name || (filter === 'matches' ? 'Review' : 'Add name');
    const sub = document.createElement('small');
    sub.textContent = face.pose || (face.box ? 'View photo' : 'Manual tag');
    item.append(crop, label, sub);
    item.addEventListener('click', () => editor(face));
    return item;
  }

  async function load(quiet = false) {
    clearTimeout(timer);
    const mine = ++seq;
    const data = await api('list', { id, filter, name, offset });
    if (!dialog.open || mine !== seq) return;
    if (!data.configured) return show('intro');
    if (filter !== 'new' && (!data.names.length || (name && !data.names.includes(name)))) {
      filter = 'new'; name = ''; offset = 0; return load();
    }
    if (offset && offset >= data.total) { offset = Math.max(0, offset - 36); return load(); }
    if (!quiet) show('browser');
    progress(data);
    el('tabs').hidden = !!id;
    el('photo').hidden = !id;
    for (const tab of dialog.querySelectorAll('[data-filter]')) {
      tab.setAttribute('aria-pressed', tab.dataset.filter === filter);
      tab.disabled = tab.dataset.filter !== 'new' && !data.names.length;
    }
    el('filter').hidden = filter === 'new';
    el('search').hidden = !name;
    const options = data.names.map(n => new Option(n, n));
    if (filter !== 'matches') options.unshift(new Option('Everyone', ''));
    el('filter').replaceChildren(...options);
    el('filter').value = name;
    el('names').replaceChildren(...data.names.map(n => new Option(n, n)));
    const help = id ? 'Choose a face in this photo or add someone the scanner missed.' :
      filter === 'matches' ? 'Check possible matches for ' + name + '. Open a face to confirm or dismiss it.' :
      filter === 'named' ? 'Choose a person to search their photos. Open a face to edit a name, pose or note.' :
      'Choose a face to name it. Then review possible matches or search for a name and a detail, like “Sam sitting”.';
    const empty = id && data.photoState === 'skipped' ? 'Make the original available locally and retry.' :
      data.running ? 'Scanning local photos…' : filter === 'matches' ? 'No more possible matches for ' + name + '.' :
      id ? 'No faces detected here.' : filter === 'named' ? 'No names yet.' : 'No unnamed faces here.';
    el('help').textContent = data.total ? help : empty;
    el('grid').replaceChildren(...data.items.map(tile));
    el('pages').hidden = data.total <= 36;
    el('range').textContent = (offset + 1) + '–' + (offset + data.items.length) + ' of ' + data.total;
    button('prev').disabled = offset === 0;
    button('next').disabled = offset + data.items.length >= data.total;
    if (data.running) {
      const token = seq;
      async function poll() {
        const status = await api('status');
        if (!dialog.open || token !== seq) return;
        progress(status);
        if (!status.running || !data.items.length || (id && !data.photoState)) return load(true);
        timer = setTimeout(() => poll().catch(error), 1600);
      }
      timer = setTimeout(() => poll().catch(error), 1600);
    }
  }

  function editor(face) {
    show('editor');
    editing = face;
    const review = filter === 'matches';
    el('edit-title').textContent = review ? 'Is this ' + name + '?' : face.name ? 'Edit person' : face.box ? 'Name this face' : 'Add to this photo';
    el('name').value = face.name || (review ? name : '');
    el('note').value = face.note || '';
    el('pose').value = face.pose || '';
    el('save').textContent = review ? 'Confirm name' : 'Save name';
    button('remove').hidden = !face.name;
    button('reject').hidden = !review;
    el('frame').querySelector('img').src = thumb(face.id);
    const marker = el('frame').querySelector('i');
    marker.hidden = !face.box;
    if (face.box) {
      const [x, y, w, h] = face.box;
      Object.assign(marker.style, { left: x * 100 + '%', top: y * 100 + '%', width: w * 105 + '%', height: h * 105 + '%' });
    }
    el('name').focus();
  }
  async function save(remove) {
    const value = remove ? '' : el('name').value.trim();
    if (!remove && !value) throw new Error('Enter a name.');
    if (el('save').disabled) return;
    el('save').disabled = true;
    try {
      await api('edit', { key: editing.key, id: editing.id, name: value, pose: el('pose').value, note: el('note').value });
      if (filter === 'named' && name && name !== value) { name = ''; offset = 0; }
      await load();
    } finally { el('save').disabled = false; }
  }
  async function act(action) {
    switch (action) {
      case 'close': return dialog.close();
      case 'start': case 'pause': await api(action, { id }); break;
      case 'add': return editor({ id });
      case 'remove': return save(true);
      case 'reject': await api('reject', { key: editing.key, id: editing.id, name }); break;
      case 'prev': offset = Math.max(0, offset - 36); break;
      case 'next': offset += 36; break;
      case 'clear': show('confirm'); button('erase').previousElementSibling.focus(); return;
      case 'erase':
        await api('clear', { confirm: true });
        el('editor').reset();
        el('grid').replaceChildren();
        el('filter').replaceChildren();
        el('names').replaceChildren();
        name = ''; filter = 'new'; offset = 0; editing = null;
        window.Find.run('');
        break;
      case 'all': id = undefined; break;
      case 'search': {
        const query = name;
        dialog.close();
        if (lbId) closeLightbox();
        setView('search');
        window.Find.run(query);
        return;
      }
    }
    await load();
  }
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-people]');
    if (!target) return;
    event.preventDefault();
    target.closest('[popover]')?.hidePopover();
    id = target.id === 'lb-people' ? lbId : undefined;
    filter = 'new'; name = ''; offset = 0;
    show('');
    dialog.showModal();
    load().catch(error);
  });
  dialog.addEventListener('keydown', event => event.stopPropagation());
  dialog.addEventListener('close', () => {
    show('');
    editing = null;
    el('editor').reset();
    el('frame').querySelector('img').removeAttribute('src');
    for (const part of ['grid', 'filter', 'names', 'help', 'edit-title']) el(part).replaceChildren();
  });
  dialog.addEventListener('click', event => {
    const target = event.target.closest('button');
    if (target?.dataset.act) act(target.dataset.act).catch(error);
    if (target?.dataset.filter) {
      filter = target.dataset.filter;
      name = filter === 'matches' ? name || el('names').options[0]?.value : '';
      offset = 0;
      load().catch(error);
    }
  });
  el('filter').addEventListener('change', () => { name = el('filter').value; offset = 0; load().catch(error); });
  el('editor').addEventListener('submit', event => { event.preventDefault(); save(false).catch(error); });
})();
