'use strict';
// One transient, non-interactive enlargement for small pictures and file icons.
// Keyboard and mouse share it. A normal click still opens the original viewer.
window.QuickPreview = (() => {
  const selector = '#gallery .tile-open, .find-row[data-key] .find-ico, .find-tile[data-key], [data-preview-id], [data-recent-id], [data-open].th-open';
  const tileRecords = new WeakMap();
  const visual = record => ['image','sticker','video'].includes(record.kind) ||
    (record.kind === 'document' && ['image','pdf','video'].includes(PreviewFormat.of(record)));
  let owner, card, timer, playTimer;
  const visible = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.target === owner && !entry.isIntersecting) close();
  });
  function close() {
    visible.disconnect();
    clearTimeout(timer);
    clearTimeout(playTimer);
    if (card) {
      FilePreviews.removeCard(card);
      const player = card.querySelector('video');
      if (player) { player.pause(); player.removeAttribute('src'); player.load(); }
      card.remove();
    }
    owner = card = null;
  }
  function mediaFor(target) {
    const result = target.closest('[data-key]');
    if (result) return window.Find?.previewRecord(result.dataset.key);
    const tile = target.closest('.tile');
    if (tileRecords.has(tile)) return tileRecords.get(tile);
    const id = target.dataset.previewId || target.dataset.recentId || target.dataset.open || tile?.dataset.id;
    return id && allItems.find(r => r.id === id);
  }
  function show(target, keyboard) {
    if (!target.isConnected || !target.getClientRects().length || document.hidden ||
        target.closest('.picking, [inert]') || (target.closest('#gallery') && document.body.classList.contains('selecting'))) return close();
    const record = mediaFor(target);
    if (!record) return close();
    const clip = record.kind === 'video' || (record.kind === 'document' && PreviewFormat.of(record) === 'video');
    const anchor = target.querySelector('.find-ico, .home-thumb') || target;
    card = document.createElement('div');
    card.className = 'quick-preview';
    card.setAttribute('aria-hidden', 'true');
    const body = document.createElement('div'), caption = document.createElement('div');
    body.className = 'quick-preview-body';
    caption.className = 'quick-preview-name';
    caption.dir = 'auto';
    caption.textContent = libraryTitle(record) || LibraryOrder.filename(record);
    card.append(body, caption);
    if (visual(record)) {
      const still = document.createElement('img');
      still.alt = '';
      still.decoding = 'async';
      still.src = thumbUrl(record);
      still.onerror = () => {
        const fallback = document.createElement('span');
        fallback.textContent = LibraryOrder.filename(record) || 'Preview unavailable';
        still.replaceWith(fallback);
      };
      body.append(still);
      if (clip && !keyboard && record.serve && !wantsStill && window.Workspace?.videoPreview()) {
        // Wait for an intentional hover. Scrolling, switching windows or
        // moving to the next file cancels the read and releases the decoder.
        playTimer = setTimeout(() => {
          if (owner !== target || !target.isConnected || !target.matches(':hover') ||
              document.hidden || !window.Workspace?.videoPreview()) return;
          const player = document.createElement('video');
          player.playsInline = player.muted = player.loop = true;
          player.poster = still.src;
          player.src = record.serve;
          body.append(player);
          player.play().catch(() => player.remove());
        }, 220);
      }
    } else {
      const surface = document.createElement('div');
      surface.className = 'filetile';
      const icon = document.createElement('div');
      icon.className = 'fileicon';
      icon.innerHTML = homeIcon(FilePreviews.isRecording(record) ? 'voice' : 'document');
      surface.append(icon);
      body.append(surface);
      FilePreviews.decorateCard(body, record, AI.labelFor(record.id)?.label);
    }
    const rect = anchor.getBoundingClientRect();
    document.body.append(card);
    visible.observe(target);
    const {width} = card.getBoundingClientRect();
    // Leave the current filename visible. Position against the original row
    // so a document that fills in later grows away from the pointer.
    const row = target.closest('.find-row, html[data-layout="list"] #gallery .tile');
    const bounds = row?.getBoundingClientRect();
    const height = Math.min(250, innerHeight * 0.55) + 48;
    let x = rect.right + width + 18 <= innerWidth ? rect.right + 10 : rect.left - width - 10;
    if (bounds && (bounds.bottom + height + 14 <= innerHeight || bounds.top >= height + 14)) {
      x = rect.left;
      if (bounds.bottom + height + 14 <= innerHeight) card.style.top = (bounds.bottom + 6) + 'px';
      else card.style.bottom = (innerHeight - bounds.top + 6) + 'px';
    } else {
      if (bounds && bounds.right - width > rect.right + 24) x = bounds.right - width;
      const y = rect.top + (rect.height - height) / 2;
      card.style.top = Math.max(8, Math.min(innerHeight - height - 8, y)) + 'px';
    }
    card.style.left = Math.max(8, Math.min(innerWidth - width - 8, x)) + 'px';
  }
  function queue(event) {
    const keyboard = event.type === 'focusin';
    if (event.pointerType === 'touch' || event.buttons || (keyboard && !event.target.matches(':focus-visible'))) return;
    const target = keyboard && event.target.matches('.find-row[data-key]') ? event.target : event.target.closest(selector);
    if (!target || target === owner || innerWidth < 600 || innerHeight < 340) return;
    // Grid photos already have a large still, and grid videos play in place.
    if (target.matches('.tile-open') && document.documentElement.dataset.layout !== 'list' && !target.querySelector('.filetile')) return;
    close();
    owner = target;
    timer = setTimeout(() => show(target, keyboard), 180);
  }
  function leave(event) {
    if (owner && owner.contains(event.target) && (!(event.relatedTarget instanceof Node) || !owner.contains(event.relatedTarget))) close();
  }
  document.addEventListener('pointerover', queue);
  document.addEventListener('focusin', queue);
  document.addEventListener('pointerout', leave);
  document.addEventListener('focusout', leave);
  for (const name of ['pointerdown','dragstart','visibilitychange','scroll']) document.addEventListener(name, close, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && card) { event.preventDefault(); event.stopPropagation(); }
    close();
  }, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);
  return {close, visual, bindTile: (tile, record) => tileRecords.set(tile, record)};
})();
