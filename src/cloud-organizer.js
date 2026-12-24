'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { cloudRelative } = require('./storage-layout');
const { inside, prepareParent, hashFile, compareCopy, copyNew } = require('./cloud-io');

const layouts = new Set(['content', 'flat', 'source-date']);
const key = file => process.platform === 'win32' ? file.toLowerCase() : file;
async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
function createOrganizer({ cfg, store, backup, settings, catalog = require('./cloud-catalog') }) {
  const journal = path.join(cfg.DATA_DIR, 'cloud-folder-moves.ndjson');
  let state = { running:false, done:0, total:0, failed:0, cancelled:false, message:'', canUndo:false };
  let cancel = false, planning = false, lastPreview, expiry;
  fs.access(journal).then(() => { state.canUndo = true; }, () => {});

  // Up to 2.12.0 a file was copied straight to its new name, so a move that was
  // cut off left part of it there, a conflict ever after. The journal knows the
  // moves that were begun and never confirmed.
  async function unconfirmed() {
    let raw = '';
    try { raw = await fs.readFile(journal, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const latest = new Map();
    for (const line of raw.split('\n')) {
      try { const row = JSON.parse(line); if (row.moveId) latest.set(row.moveId, row); } catch (_) {}
    }
    return new Set([...latest.values()].filter(row => row.owned === false).map(row => key(row.from) + '\0' + key(row.to)));
  }
  // Whether any item counts this cloud file as its own, be it only by the name
  // it was saved under. `ids` are the items that are on their way there.
  function owned(file, ids) {
    const relative = path.relative(cfg.CLOUD_ROOT, file), wanted = key(relative), name = key(path.basename(file));
    if (catalog.shared(relative, '')) return true;
    return (store.everyRecord ? store.everyRecord() : store.listRecords({})).some(rec =>
      (typeof rec.cloudFile === 'string' && key(path.normalize(rec.cloudFile)) === wanted) ||
      (!ids.includes(rec.id) && key(String(rec.filename)) === name && ['flat', 'source-date'].some(layout => key(cloudRelative(rec, layout)) === wanted)));
  }
  // Only such a leftover may be replaced: nobody's, and the start of the file
  // that was being copied, followed by nothing or only zeros.
  async function isLeftover({ from, to, ids }, begun, root) {
    if (!(await begun).has(key(from) + '\0' + key(to))) return false;
    if (!(await stat(to))?.isFile() || !inside(root, await fs.realpath(to)) || owned(to, ids)) return false;
    return await compareCopy(from, to) === 'start';
  }

  async function plan(layout) {
    if (!layouts.has(layout)) throw Error('Choose a valid cloud folder layout.');
    if (!cfg.CLOUD_ROOT) throw Error('Choose a cloud folder first.');
    const root = await fs.realpath(cfg.CLOUD_ROOT), bySource = new Map();
    const records = store.listRecords({});
    for (let i = 0; i < records.length; i++) {
      if (i % 100 === 0) await new Promise(resolve => setImmediate(resolve));
      const rec = records[i];
      if (rec.sample || rec.source === 'pcloud') continue;
      const evidence = layout === 'content' ? catalog.evidence(rec) : undefined;
      const to = path.join(cfg.CLOUD_ROOT, cloudRelative(rec, layout, evidence));
      const previous = [catalog.pathFor(rec), cloudRelative(rec, 'flat'), cloudRelative(rec, 'source-date')];
      for (const relative of new Set(previous.filter(Boolean))) {
        const from = path.join(cfg.CLOUD_ROOT, relative), sourceKey = key(from);
        let entry = bySource.get(sourceKey);
        if (!entry) { entry = { from, to, ids: [], sharedConflict:false }; bySource.set(sourceKey, entry); }
        entry.ids.push(rec.id);
        if (key(entry.to) !== key(to)) entry.sharedConflict = true;
      }
    }
    const entries = [...bySource.values()], found = [];
    let begun;
    let next = 0, conflicts = 0;
    async function inspect() {
      while (next < entries.length) {
        const entry = entries[next++], { from, to, ids } = entry;
        if (!entry.sharedConflict && key(from) === key(to)) continue;
        const info = await stat(from);
        if (!info) continue;
        if (entry.sharedConflict || !info.isFile() || !inside(root, await fs.realpath(from)) || (await stat(to) && !await isLeftover(entry, begun ||= unconfirmed(), root))) {
          conflicts++; continue;
        }
        found.push({ from, to, ids, size:info.size, mtime:info.mtimeMs });
      }
    }
    await Promise.all(Array.from({ length:4 }, inspect));
    const targets = new Map(), owners = new Map();
    for (const row of found) {
      const dest = key(row.to);
      targets.set(dest, (targets.get(dest) || 0) + 1);
      for (const id of row.ids) owners.set(id, (owners.get(id) || 0) + 1);
    }
    const rows = found.filter(row => targets.get(key(row.to)) === 1 && row.ids.every(id => owners.get(id) === 1));
    return { root, selected: cfg.CLOUD_ROOT, rows, layout, conflicts: conflicts + found.length - rows.length };
  }

  async function preview(layout = 'content') {
    if (state.running || planning) throw Error('A cloud folder operation is already running.');
    planning = true;
    clearTimeout(expiry); lastPreview = null;
    try {
      const p = await plan(layout), previewId = randomUUID();
      lastPreview = { ...p, previewId };
      expiry = setTimeout(() => { lastPreview = null; }, 15 * 60 * 1000);
      expiry.unref?.();
      return { previewId, root:p.selected, count:p.rows.length, bytes:p.rows.reduce((n,row) => n + row.size, 0),
        conflicts:p.conflicts, examples:p.rows.slice(0,5).map(({ from, to }) => ({ from, to })) };
    } finally { planning = false; }
  }

  async function readJournal(repairTail = false) {
    const raw = await fs.readFile(journal, 'utf8'), lines = raw.split('\n'), rows = [];
    let torn = false;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      try { rows.push(JSON.parse(lines[i])); }
      catch (error) {
        if (i !== lines.length - 1) throw Error('A cloud move journal entry is unreadable. Recovery history was kept.');
        // Preserve a torn append for diagnosis and recover the complete
        // moves before it. No source is removed until a complete row exists.
        await fs.writeFile(journal + '.incomplete-' + randomUUID(), lines[i]);
        torn = true;
      }
    }
    if (repairTail && !raw.endsWith('\n')) {
      if (torn) await fs.truncate(journal, Buffer.byteLength(raw.slice(0,raw.lastIndexOf('\n') + 1)));
      else if (raw.length) await fs.appendFile(journal,'\n');
    }
    // Once an exclusive copy succeeded, its second line confirms ownership
    // for interrupted moves. A raced destination is never undo's to remove.
    const latest = new Map();
    for (const row of rows) latest.set(row.moveId || Symbol(), row);
    return [...latest.values()].reverse();
  }
  async function prepareJournal() {
    let fd;
    try { fd = await fs.open(journal,'r'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    let repair = false;
    try {
      const { size } = await fd.stat(), last = Buffer.alloc(1);
      if (size) { await fd.read(last,0,1,size - 1); repair = last[0] !== 10; }
    } finally { await fd.close(); }
    if (repair) await readJournal(true);
  }
  function run(undo, layout, previewId) {
    if (state.running || planning || backup.statusBusy?.()) return { ok:false, error:'A storage operation is already running.' };
    if (!cfg.CLOUD_ROOT) return { ok:false, error:'Choose a cloud folder first.' };
    const selected = lastPreview;
    if (!undo && (!selected || selected.previewId !== previewId || selected.layout !== layout || selected.selected !== cfg.CLOUD_ROOT)) {
      return { ok:false, error:'Preview the folder changes again before organizing.' };
    }
    clearTimeout(expiry); lastPreview = null;
    state = { ...state, running:true, done:0, total:0, failed:0, cancelled:false, message:undo ? 'Restoring previous folders…' : 'Organizing existing cloud files…' };
    cancel = false; cfg.CLOUD_ORGANIZING = true;
    (async () => {
      try {
        const folder = cfg.CLOUD_ROOT, root = await fs.realpath(folder);
        if (!undo && key(selected.root) !== key(root)) throw Error('The cloud folder changed. Preview the changes again.');
        const rows = undo ? await readJournal() : selected.rows;
        if (!undo) { await prepareJournal(); settings.write({ cloudLayout:layout }); cfg.CLOUD_LAYOUT = layout; }
        state.total = rows.length;
        await fs.mkdir(cfg.DATA_DIR, { recursive:true });
        const retained = [];
        for (let i = 0; i < rows.length; i++) {
          if (cancel) { state.cancelled = true; if (undo) retained.push(...rows.slice(i)); break; }
          const row = rows[i], from = undo ? row.to : row.from, to = undo ? row.from : row.to;
          const remember = () => { if (row.ids?.length) catalog.remember(row.ids, path.relative(folder,to)); };
          try {
            if (cfg.CLOUD_ROOT !== folder || !inside(path.resolve(folder),path.resolve(from)) || !inside(path.resolve(folder),path.resolve(to))) {
              throw Error('The configured cloud folder changed. Reconnect the original folder.');
            }
            if (!undo && store.get && row.ids.some(id => !store.get(id) || store.get(id).purged || store.isHidden?.(id))) {
              throw Error('An archive entry changed after preview. Its file was left in place.');
            }
            const info = await stat(from);
            if (!info) {
              const original = undo && await stat(to);
              if (original?.isFile() && inside(root,await fs.realpath(to)) && await hashFile(to) === row.hash) {
                remember(); state.done++; continue;
              }
              throw Error('A file is no longer available. Reconnect its drive and retry.');
            }
            if (!info.isFile() || !inside(root,await fs.realpath(from))) throw Error('File leaves the selected cloud folder.');
            if (undo && row.owned === false) throw Error('An interrupted move could not verify ownership. Both files were left in place.');
            if (info.size !== row.size || (Math.abs(info.mtimeMs - row.mtime) > 2 && !(undo && await hashFile(from) === row.hash))) {
              throw Error('File changed after preview. It was left in place.');
            }
            const destination = await stat(to);
            let leftover = false;
            if (destination) {
              if (!path.relative(await fs.realpath(from), await fs.realpath(to))) throw Error('Two paths refer to the same file. It was left in place.');
              if (undo && destination.isFile() && inside(root,await fs.realpath(to)) && await hashFile(from) === row.hash && await hashFile(to) === row.hash) {
                remember(); await fs.unlink(from); state.done++; continue;
              }
              leftover = !undo && await isLeftover(row, unconfirmed(), root);
              if (!leftover) throw Error('Destination already exists. Both files were left in place.');
            }
            await prepareParent(folder, to);
            const hash = row.hash || await hashFile(from);
            if (!undo) {
              Object.assign(row, { hash, moveId:randomUUID(), owned:false });
              await fs.appendFile(journal, JSON.stringify(row) + '\n'); state.canUndo = true;
            }
            if (await copyNew(from, to, () => !leftover || owned(to, row.ids)) !== 'copied') {
              throw Error('Destination already exists. Both files were left in place.');
            }
            if (!undo) { row.owned = true; await fs.appendFile(journal, JSON.stringify(row) + '\n'); }
            if (await hashFile(to) !== hash || await hashFile(from) !== hash) throw Error('File changed during copying. Both copies were kept.');
            await fs.utimes(to,info.atime,info.mtime);
            remember(); // Commit the verified path before the old name is removed.
            await fs.unlink(from); state.done++;
          } catch (error) { state.failed++; state.message = error.message; if (undo) retained.push(row); }
          await new Promise(resolve => setImmediate(resolve));
        }
        if (undo) {
          if (retained.length) {
            await fs.writeFile(journal + '.tmp', retained.reverse().map(row => JSON.stringify(row)).join('\n') + '\n');
            await fs.rename(journal + '.tmp', journal);
          } else { await fs.rm(journal,{ force:true }); state.canUndo = false; }
        }
        const detail = state.failed ? ' · ' + state.failed + ' left in place. ' + state.message : '.';
        state.message = state.done + ' file' + (state.done === 1 ? '' : 's') + (undo ? ' restored' : ' organized') + (state.cancelled ? ' · stopped' : '') + detail;
      } catch (error) { state.message = error.message; state.failed++; }
      finally { state.running = false; cfg.CLOUD_ORGANIZING = false; backup.resumeArrivals?.(); }
    })();
    return { ok:true, started:true };
  }
  return {
    preview, start:(layout, id) => run(false, layout, id), undo:() => run(true),
    stop:() => { cancel = true; return { ok:true }; }, status:() => ({ ...state }),
  };
}
let instance;
const get = () => instance ||= createOrganizer({ cfg:require('./config'), store:require('./store'), backup:require('./backup'), settings:require('./settings') });
module.exports = { createOrganizer, preview:layout => get().preview(layout), start:(layout,id) => get().start(layout,id),
  undo:() => get().undo(), stop:() => get().stop(), status:() => get().status() };
