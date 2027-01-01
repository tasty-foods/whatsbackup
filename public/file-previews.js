'use strict';

const FilePreviews = (() => {
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const isRecording = record => record.kind === 'voice' || record.kind === 'audio';
  const previewUrl = record => '/api/media/' + encodeURIComponent(record.id) + '/document-preview';
  const cardRecords = new WeakMap(), pending = new Map(), waiting = new Set();
  // Only compact text or cell previews can stay warm while filtering. Keep
  // them bound to the current record. Never hold a cover or a full document.
  const recent = new Map();
  const CARD_LIMIT = 3;
  function headingFor(record, label, format) {
    const ext = format === 'file' ? LibraryOrder.filename(record).match(/\.([a-z0-9]{1,8})$/i)?.[1] : PreviewFormat.extension(record);
    const type = ext?.toUpperCase() || (isRecording(record) ? 'Audio' : 'File');
    const duration = label?.seconds ?? label?.duration;
    let detail = '';
    if (Number.isFinite(duration) && duration > 0) {
      const seconds = Math.round(duration);
      detail = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    } else if (Number.isFinite(record.size) && record.size > 0) detail = fmtBytes(record.size);
    return [type, detail].filter(Boolean).join(' · ');
  }
  const columnName = index => {
    let name = '';
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
    return name;
  };

  function table(chunk, compact) {
    const grid = element('table', compact ? 'sheet-snippet' : 'sheet-table');
    if (!compact && chunk.rows.length) {
      const heading = grid.createTHead().insertRow();
      heading.append(element('th'));
      chunk.rows[0].forEach((_, index) => {
        const th = element('th', '', columnName((chunk.firstColumn || 0) + index));
        th.scope = 'col'; heading.append(th);
      });
    }
    const body = grid.createTBody();
    chunk.rows.forEach((values, index) => {
      const row = body.insertRow();
      if (!compact) {
        const th = element('th', '', (chunk.firstRow || 1) + index);
        th.scope = 'row'; row.append(th);
      }
      for (const value of values) { const cell = row.insertCell(); cell.dir = 'auto'; cell.textContent = value; }
    });
    return grid;
  }
  function cardContents(surface, heading, chunk) {
    surface.className = 'filetile written-preview';
    const title = element('span', 'preview-caption', heading);
    const content = chunk.rows ? table(chunk, true) : element('p', 'preview-excerpt', chunk.text);
    content.dir = 'auto';
    const body = element('div', 'card-preview-body');
    body.append(content);
    surface.replaceChildren(title, body);
  }
  async function readCard(surface, record) {
    const url = previewUrl(record) + '?compact=1';
    try {
      if (!pending.has(url)) pending.set(url, requestJson(url).finally(() => pending.delete(url)));
      const data = await pending.get(url);
      if (!surface.isConnected || cardRecords.get(surface) !== record) return;
      if (data.cover) {
        const img = element('img', 'file-thumbnail');
        img.alt = 'Saved cover of ' + LibraryOrder.filename(record);
        img.src = 'data:image/jpeg;base64,' + data.cover.data;
        surface.className = 'filetile visual-preview'; surface.replaceChildren(img);
        return;
      }
      const chunk = data.chunks[0];
      if (chunk && (chunk.rows?.length || chunk.text?.trim())) {
        if (recent.size >= 80) recent.delete(recent.keys().next().value);
        recent.set(record, { chunk, at: Date.now() });
        cardContents(surface, chunk.section || 'Document', chunk);
      }
    } catch { /* Keep the filename or saved excerpt when the drive is offline. */ }
    finally { pump(); }
  }
  // Scrolling past many documents must not queue a reader for every file.
  // Leave the waiting ones observed until a reader is available.
  function pump() {
    for (const surface of waiting) {
      const record = cardRecords.get(surface);
      // A hover popover for a tile already loading can share its request
      // immediately, even if all the reader slots are busy.
      if (record && pending.size >= CARD_LIMIT && !pending.has(previewUrl(record) + '?compact=1')) continue;
      waiting.delete(surface);
      cards.unobserve(surface);
      if (surface.isConnected && record) readCard(surface, record);
    }
  }
  const cards = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) waiting.add(entry.target);
      else waiting.delete(entry.target);
    }
    pump();
  }, { rootMargin: '180px' });
  function removeCard(tile) {
    const surface = tile.querySelector('.filetile');
    if (!surface) return;
    cards.unobserve(surface);
    waiting.delete(surface);
    cardRecords.delete(surface);
  }

  function decorateCard(tile, record, label) {
    const surface = tile.querySelector('.filetile');
    if (!surface) return;
    tile.classList.add('has-file-preview');
    if (!isRecording(record) && record.kind !== 'document') return;
    const format = PreviewFormat.of(record);
    const heading = headingFor(record, label, format);
    const recording = isRecording(record) || format === 'audio';
    const first = [recording && label?.transcript, label?.caption, label?.summary, label?.title]
      .find(text => typeof text === 'string' && text.trim() && text !== LibraryOrder.filename(record));
    if (first) {
      const title = recording && first === label?.transcript ? heading + ' · Transcript' : heading;
      cardContents(surface, title, { text: first.slice(0, first === label?.summary ? 90 : 500) });
    } else {
      const kind = surface.querySelector('.filekind');
      if (kind) kind.textContent = heading;
      else surface.append(element('span', 'filekind', heading));
      surface.classList.add('file-summary');
    }
    if (recording) return;
    if (['pdf', 'image', 'video'].includes(format)) {
      const img = element('img', 'file-thumbnail');
      img.alt = format === 'pdf' ? 'First page of ' + LibraryOrder.filename(record) : 'File preview';
      img.loading = 'lazy'; img.decoding = 'async';
      img.onload = () => { surface.className = 'filetile visual-preview'; surface.replaceChildren(img); };
      img.onerror = () => img.remove();
      img.src = thumbUrl(record);
      surface.append(img);
    } else if (format === 'text' || format === 'sheet') {
      const saved = recent.get(record);
      if (saved && Date.now() - saved.at < 60000) {
        cardContents(surface, saved.chunk.section || 'Document', saved.chunk);
        return;
      }
      cardRecords.set(surface, record);
      cards.observe(surface);
    }
  }

  function layout(record) {
    const reading = record.kind === 'document' || isRecording(record);
    els.lightbox.classList.toggle('reading-file', reading);
    els.lightbox.classList.remove('details-open');
    const title = document.getElementById('lb-file-title');
    title.textContent = reading ? libraryTitle(record) : '';
    document.getElementById('lb-details-toggle').setAttribute('aria-expanded', 'false');
  }
  document.getElementById('lb-details-toggle').addEventListener('click', event => {
    const open = els.lightbox.classList.toggle('details-open');
    event.currentTarget.setAttribute('aria-expanded', String(open));
  });

  function setTranscript(panel, text, label) {
    const section = panel?.querySelector('.reader-transcript');
    if (!section) return;
    section.hidden = !text?.trim();
    section.querySelector('h2').textContent = label?.transcriptionProvider === 'yiddish-tools' ? 'Transcript · Yiddish Tools' : 'Transcript';
    section.querySelector('p').textContent = text || '';
  }
  function recording(record, label) {
    const panel = element('div', 'recording-reader');
    const audio = element('audio');
    audio.controls = true; audio.autoplay = true; audio.src = record.serve;
    const status = element('p', 'preview-status'); status.hidden = true;
    audio.onerror = () => { status.hidden = false; status.textContent = 'Audio playback is unavailable for this file.'; };
    const section = element('section', 'reader-transcript');
    const words = element('p'); words.dir = 'auto';
    section.append(element('h2', '', 'Transcript'), words);
    panel.append(audio, status, section);
    setTranscript(panel, label?.transcript, label);
    return panel;
  }
  function unavailable(panel, record, message) {
    const status = element('div', 'file-unavailable');
    const link = element('a', '', 'Download original');
    link.href = record.serve; link.download = libraryDownloadName(record);
    status.append(element('p', '', message), link);
    panel.replaceChildren(status);
  }
  async function readDocument(panel, record, failure) {
    try {
      const data = await requestJson(previewUrl(record));
      if (!panel.isConnected) return;
      panel.replaceChildren();
      if (!data.chunks.length) {
        if (!data.cover) return unavailable(panel, record, 'This document contains no readable text or cells.');
        const cover = element('img', 'document-cover');
        cover.alt = 'Saved document cover'; cover.src = 'data:image/jpeg;base64,' + data.cover.data;
        panel.append(element('p', 'reader-note', 'Saved document cover'), cover);
        return;
      }
      if (data.savedText) panel.append(element('p', 'reader-note', 'Showing the text saved in your archive.'));
      if (data.truncated) panel.append(element('p', 'reader-note', 'Showing part of this file. Download the original to see the rest.'));
      const scroll = element('div', 'document-scroll');
      scroll.tabIndex = 0;
      if (data.chunks[0].rows) {
        const draw = index => { scroll.replaceChildren(table(data.chunks[index], false)); scroll.scrollTop = scroll.scrollLeft = 0; };
        const bar = element('div', 'sheet-bar');
        if (data.chunks.length > 1) {
          const label = element('label', '', 'Worksheet ');
          const select = element('select');
          data.chunks.forEach((chunk, i) => select.add(new Option(chunk.section, i)));
          select.onchange = () => draw(Number(select.value));
          label.append(select); bar.append(label);
        } else bar.textContent = data.chunks[0].section;
        panel.append(bar); draw(0);
      } else {
        for (const chunk of data.chunks) {
          if (chunk.page || (chunk.section && chunk.section !== 'Document')) scroll.append(element('h3', '', chunk.page ? 'Page ' + chunk.page : chunk.section));
          const words = element('p', 'document-words', chunk.text);
          words.dir = 'auto'; scroll.append(words);
        }
      }
      panel.append(scroll);
    } catch (error) {
      if (panel.isConnected) unavailable(panel, record, failure || error.message || 'This file could not be previewed.');
    }
  }
  function documentViewer(record, hit) {
    const panel = element('div', 'document-reader');
    const format = PreviewFormat.of(record);
    if (format === 'pdf') {
      const frame = element('iframe', 'pdf-frame');
      frame.title = 'PDF preview of ' + LibraryOrder.filename(record);
      frame.src = '/pdf-preview.html?' + new URLSearchParams({ id: record.id, page: hit?.page || 1 });
      panel.append(frame);
    } else if (['image', 'video', 'audio'].includes(format)) {
      const media = element(format === 'image' ? 'img' : format, 'document-media');
      const converted = thumbUrl(record) + '?size=large';
      if (format === 'image') media.alt = LibraryOrder.filename(record);
      else {
        media.controls = true; media.preload = 'metadata';
        if (format === 'video') media.poster = thumbUrl(record);
      }
      media.onerror = () => {
        if (format === 'image' && media.getAttribute('src') !== converted) media.src = converted;
        else if (format === 'video') {
          unavailable(panel, record, 'This video cannot play here. Open the original in a video player.');
          const still = element('img', 'document-cover');
          still.alt = 'Video preview';
          still.onerror = () => still.remove();
          still.src = thumbUrl(record);
          panel.prepend(still);
        }
        else readDocument(panel, record, 'This file could not be displayed.');
      };
      media.src = ['tif', 'tiff', 'svg', 'heic', 'heif'].includes(PreviewFormat.extension(record)) ? converted : record.serve;
      panel.append(media);
    } else {
      panel.append(element('p', 'preview-status', 'Opening file…'));
      readDocument(panel, record);
    }
    return panel;
  }
  window.addEventListener('message', event => {
    const frame = document.querySelector('#lb-stage .pdf-frame');
    if (event.origin !== location.origin || !frame || event.source !== frame.contentWindow) return;
    if (event.data === 'close-pdf-preview') closeLightbox();
    if (event.data === 'pdf-preview-unavailable') {
      const record = filteredCache.find(item => item.id === lbId) || lbRecord;
      if (record) readDocument(frame.parentElement, record, 'This PDF could not be opened. Check that the file is available on this PC or its cloud drive.');
    }
  });
  return { decorateCard, removeCard, resetCards: () => { cards.disconnect(); waiting.clear(); }, layout, recording, setTranscript, documentViewer, isRecording };
})();
