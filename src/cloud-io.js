'use strict';
const fs = require('node:fs/promises');
const { createReadStream, constants } = require('node:fs');
const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');

function inside(root, file) {
  const relative = path.relative(root, file);
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
async function prepareParent(root, file) {
  if (!inside(path.resolve(root), path.resolve(file))) throw Error('Destination leaves the selected cloud folder.');
  const canonical = await fs.realpath(root);
  let parent = path.dirname(file);
  for (;;) {
    try { await fs.lstat(parent); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const next = path.dirname(parent);
    if (next === parent) throw Error('No accessible destination parent.');
    parent = next;
  }
  const resolved = await fs.realpath(parent);
  if (path.relative(canonical,resolved) && !inside(canonical,resolved)) throw Error('Destination leaves the selected cloud folder.');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const final = await fs.realpath(path.dirname(file));
  if (path.relative(canonical,final) && !inside(canonical,final)) throw Error('Destination leaves the selected cloud folder.');
}
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// A file on its way to the cloud folder carries this ending until it is whole.
// Anything that lists the folder must pass over such a name.
const PART = '.whatsbackup-part';
const COMPARE_BYTES = 1024 * 1024;
const PART_MAX_AGE_MS = 24 * 3600 * 1000;

async function fill(handle, buffer, position) {
  let held = 0;
  while (held < buffer.length) {
    const { bytesRead } = await handle.read(buffer, held, buffer.length - held, position + held);
    if (!bytesRead) break;
    held += bytesRead;
  }
  return held;
}
// What a file that already has the wanted name holds, next to the file that
// was to be copied there: 'same'; 'start', the beginning of it and then
// nothing or only zeros; or 'other'. Windows reserves the full length before
// it copies, so a copy cut short can have the right size and end in zeros.
async function compareCopy(source, copy) {
  const from = await fs.open(source, 'r');
  try {
    const there = await fs.open(copy, 'r');
    try {
      const want = Buffer.allocUnsafe(COMPARE_BYTES), have = Buffer.allocUnsafe(COMPARE_BYTES), zeros = Buffer.alloc(COMPARE_BYTES);
      let ended = false;                                  // past the last byte that was copied
      for (let position = 0; ; position += COMPARE_BYTES) {
        const wanted = await fill(from, want, position), held = await fill(there, have, position);
        if (held > wanted) return 'other';
        let same = 0;
        if (!ended) {
          if (want.subarray(0, held).equals(have.subarray(0, held))) same = held;
          else while (want[same] === have[same]) same++;
        }
        if (same < held) {
          ended = true;
          if (!have.subarray(same, held).equals(zeros.subarray(0, held - same))) return 'other';
        }
        if (held < wanted) return 'start';
        if (held < COMPARE_BYTES) return ended ? 'start' : 'same';
      }
    } finally { await there.close(); }
  } finally { await from.close(); }
}

const lstat = async file => {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
// An empty file has nothing to lose, whatever date the drive gives it.
const isStill = async (file, was) => {
  const now = await lstat(file);
  return !!now && now.size === was.size && (!now.size || now.mtimeMs === was.mtimeMs);
};
// Copies a part file to a name nothing has. What an error leaves there is taken
// away again if it is the beginning of our own copy.
async function copyToFreeName(part, destination) {
  try {
    await fs.copyFile(part, destination, constants.COPYFILE_EXCL);
    if ((await fs.stat(destination)).size !== (await fs.stat(part)).size) throw Error('The copy came out a different size from the original.');
  } catch (error) {
    if (error.code !== 'EEXIST' && await compareCopy(part, destination).catch(() => '') === 'start') await fs.unlink(destination).catch(() => {});
    throw error;
  }
  await fs.rm(part, { force: true }).catch(() => {});
}
// For a drive that does not let a rename take the place of a file, and for a
// program that keeps the file that has the name open: that file goes first. It
// is `old`, our empty claim or a leftover, and only while it is still that. A
// leftover is moved aside and comes back when the new one cannot be put there.
async function nameAfterFreeing(part, destination, old, leftover, refused) {
  const aside = leftover && leftover.size && `${destination}.${randomBytes(6).toString('hex')}${PART}`;
  try {
    if (await isStill(destination, old)) await (aside ? fs.rename(destination, aside) : fs.unlink(destination));
  } catch (_) { throw refused; }
  const putBack = async () => { try { if (aside && await lstat(aside) && !await lstat(destination)) await fs.rename(aside, destination); } catch (_) {} };
  try {
    if (await lstat(destination)) return false;
    try { await fs.rename(part, destination); }
    catch (_) { await copyToFreeName(part, destination); }
  } catch (error) {
    await putBack();
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  if (aside) await fs.unlink(aside).catch(() => {});
  return true;
}
// How often a refused rename is tried again. Once the waiting has been for
// nothing it is not done for every next file too, until a rename works again.
const PATIENCE = 5;
let patience = PATIENCE;
// Gives a finished part file its real name. A rename replaces whatever has the
// name, so the name is first claimed with an empty file, which fails when
// something is there. `leftover` is the one file that may be replaced: a
// cut-short copy already looked at, still exactly as it was then.
async function nameCopy(part, destination, leftover = null) {
  let old = leftover;
  if (leftover) { if (!await isStill(destination, leftover)) return false; }
  else {
    try { await (await fs.open(destination, 'wx')).close(); }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    old = { size: 0 };
  }
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(part, destination); patience = PATIENCE; return true; }
    catch (error) {
      // A virus scan or the drive itself can hold a new file for a moment.
      if (attempt < patience && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (await lstat(destination) && !await isStill(destination, old)) return false;   // someone wrote to it meanwhile
        continue;
      }
      const named = await nameAfterFreeing(part, destination, old, leftover, error);
      if (named) patience = 0;
      return named;
    }
  }
}
// Copies a file to a name of its own: 'copied'; 'same' when the name already
// holds exactly these bytes; 'taken' when it holds anything else. A copy cut
// short is replaced only while no item counts it as its own (`owned`).
async function copyNew(source, destination, owned) {
  const existing = await lstat(destination);
  if (existing) {
    const holds = existing.isFile() ? await compareCopy(source, destination) : 'other';
    if (holds === 'same') return 'same';
    if (holds === 'other' || owned()) return 'taken';
  }
  const part = destination + PART;
  try {
    const before = await fs.stat(source);
    await fs.copyFile(source, part);
    const after = await fs.stat(source), copied = await fs.stat(part);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || copied.size !== before.size) throw Error('The source changed during copying. Both files were kept.');
    if (await nameCopy(part, destination, existing)) return 'copied';
  } catch (error) { await fs.rm(part, { force: true }).catch(() => {}); throw error; }
  await fs.rm(part, { force: true });
  return 'taken';
}
// A part file is left behind for good when its item is given another name
// before the copy is tried again. `ours` tells a name this app made; a part can
// have a random ending of its own after that name.
async function removeAbandonedParts(folders, ours, now = Date.now()) {
  let removed = 0;
  for (const folder of folders) {
    let names = [];
    try { names = await fs.readdir(folder); } catch (_) {}
    for (const name of names) {
      if (!name.endsWith(PART)) continue;
      const whole = name.slice(0, -PART.length);
      if (!ours(whole) && !ours(whole.replace(/\.[0-9a-f]{12}$/, ''))) continue;
      const file = path.join(folder, name);
      try {
        // A copy keeps the date of the original: the newest of the three says when it was made.
        const info = await fs.lstat(file);
        if (!info.isFile() || now - Math.max(info.mtimeMs, info.ctimeMs, info.birthtimeMs) < PART_MAX_AGE_MS) continue;
        await fs.unlink(file); removed++;
      } catch (_) {}
    }
  }
  return removed;
}
module.exports = { inside, prepareParent, hashFile, PART, compareCopy, nameCopy, copyNew, removeAbandonedParts };
