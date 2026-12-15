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
  const cardRecords = new WeakMap(), pending = new Map();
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
  async function readCard(surface) {
    const record = cardRecords.get(surface);
    const url = previewUrl(record) + '?compact=1';
    if (!pending.has(url)) pending.set(url, requestJson(url).finally(() => pending.delete(url)));
    try {
      const data = await pending.get(url);
      if (!surface.isConnected) return;
      if (data.cover) {
        const img = element('img', 'file-thumbnail');
        img.alt = 'Saved cover of ' + LibraryOrder.filename(record);
        img.src = 'data:image/jpeg;base64,' + data.cover.data;
        surface.className = 'filetile visual-preview'; surface.replaceChildren(img);
        return;
      }
      const chunk = data.chunks[0];
      if (chunk && (chunk.rows?.length || chunk.text?.trim())) {
        cardContents(surface, chunk.section || 'Document', chunk);
      }
    } catch { /* Keep the filename or saved excerpt when the drive is offline. */ }
  }
  const cards = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      cards.unobserve(entry.target);
      readCard(entry.target);
    }
  }, { rootMargin: '180px' });

  function decorateCard(tile, record, label) {
    const surface = tile.querySelector('.filetile');
    if (!surface) return;
    tile.classList.add('has-file-preview');
    if (isRecording(record)) {
      if (label?.transcript?.trim()) cardContents(surface, 'Transcript', { text: label.transcript });
      return;
    }
    if (record.kind !== 'document') return;
    const format = PreviewFormat.of(record);
    if (label?.caption?.trim() && label.caption !== LibraryOrder.filename(record)) cardContents(surface, 'Document', { text: label.caption });
    if (['pdf', 'image', 'video'].includes(format)) {
      const img = element('img', 'file-thumbnail');
      img.alt = format === 'pdf' ? 'First page of ' + LibraryOrder.filename(record) : 'File preview';
      img.loading = 'lazy'; img.decoding = 'async';
      img.onload = () => { surface.className = 'filetile visual-preview'; surface.replaceChildren(img); };
      img.onerror = () => {
        if (format === 'image' && ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif'].includes(PreviewFormat.extension(record))
          && record.size < 8 * 1024 * 1024 && img.getAttribute('src') !== record.serve) img.src = record.serve;
        else img.remove();
      };
      img.src = thumbUrl(record);
      surface.append(img);
    } else if (format === 'text' || format === 'sheet') {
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
      else { media.controls = true; media.preload = 'metadata'; }
      media.onerror = () => {
        if (format === 'image' && media.getAttribute('src') !== converted) media.src = converted;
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
  return { decorateCard, resetCards: () => cards.disconnect(), layout, recording, setTranscript, documentViewer, isRecording };
})();
