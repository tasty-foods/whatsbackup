'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inside } = require('../src/cloud-io');

// Keep errors independent of filesystem exceptions, server replies, and
// provider responses. The batch can pause when account verification fails.
const messages = {
  ineligible: 'Keep this file on the PC. It needs an independent backup and a copy in the default media folder.',
  changed: 'A file, folder or backup changed while it was being checked. The PC copy was kept.',
  verification: 'Could not verify the original with pCloud. Check your connection and backup before trying again.',
  trash: 'Windows could not move the PC copy to the Recycle Bin.',
};
function failed(code) { return { ok: false, code, error: messages[code] }; }
function same(a, b) { return typeof b === 'string' && path.isAbsolute(b) && !path.relative(a, b); }
function normal(file, folder = false) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return false;
  const root = path.parse(file).root;
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]$/.test(root)) return false;
  const parts = file.slice(root.length).split(/[\\/]/);
  if (folder && !parts.at(-1)) parts.pop();
  return parts.every(part => part && !/:|[. ]$/.test(part));
}

function eligible(home, settings, item) {
  if (!normal(home) || item?.ok !== true || !Number.isSafeInteger(item.bytes) || item.bytes <= 0 ||
      !normal(item.local) || !normal(item.cloud)) return false;
  const media = path.join(home, 'media');
  const { mediaRoot, cloudRoot } = settings.read();
  if ((mediaRoot && !same(media, mediaRoot)) || !normal(cloudRoot, true) ||
      same(media, cloudRoot) || inside(cloudRoot, media) || inside(media, cloudRoot) ||
      !inside(cloudRoot, item.cloud) || !inside(media, item.local)) return false;
  const parts = path.relative(media, item.local).split(path.sep);
  return parts.length === 2 && ['images', 'videos', 'files'].includes(parts[0]);
}

function unchanged(a, b) {
  return ['dev', 'ino', 'size', 'nlink', 'mode', 'birthtimeNs', 'mtimeNs', 'ctimeNs'].every(field => a[field] === b[field]);
}
async function snapshot(file, bytes, mounted = false) {
  const [canonical, stat] = await Promise.all([
    fs.promises.realpath(file), fs.promises.lstat(file, { bigint: true }),
  ]);
  // pCloud Drive reports zero inode numbers. Only allow that for the
  // retained file on a different volume, after checking the server digest.
  const identity = stat.ino > 0n || (mounted && stat.ino === 0n);
  if (same(file, canonical) && stat.isFile() && stat.nlink === 1n && identity && stat.size === BigInt(bytes)) return stat;
  return null;
}

// The caller supplies an archive ID and Electron's shell.trashItem only.
// The engine checks eligibility and prepares previews. links.verify compares
// the PC bytes with the authenticated server checksum without creating a URL.
async function releaseCopy({ id, links, get, settings, home, trashItem }) {
  let stage = 'ineligible', handle;
  try {
    if (typeof id !== 'string' || !id || id.length > 1024 || id === '.' || id === '..' ||
        /[\x00-\x1f\x7f]/.test(id) || typeof trashItem !== 'function') return failed(stage);
    const route = '/api/pcloud-cache/' + encodeURIComponent(id);
    const item = await get(route);
    if (!eligible(home, settings, item)) return failed(stage);
    const { local, cloud, bytes } = item;
    const { cloudRoot } = settings.read();
    const [original, mounted] = await Promise.all([snapshot(local, bytes), snapshot(cloud, bytes, true)]);
    if (!original || !mounted ||
        (original.dev === mounted.dev && (mounted.ino === 0n || original.ino === mounted.ino))) return failed(stage);
    // Reject redirected profiles on network/removable volumes. Only the
    // app-managed folder on the Windows system volume is eligible.
    if (process.platform === 'win32') {
      const system = await fs.promises.stat(process.env.SystemRoot, { bigint: true });
      if (original.dev !== system.dev) return failed(stage);
    }

    stage = 'changed';
    handle = await fs.promises.open(local, 'r');
    if (!unchanged(original, await handle.stat({ bigint: true }))) return failed(stage);
    stage = 'verification';
    const proof = await links.verify(id);
    if (!proof || proof.error) return failed(stage);
    stage = 'changed';
    if (!same(local, proof.local) || !same(cloud, proof.cloud)) return failed(stage);
    const current = await get(route);
    if (!current?.ok || current.bytes !== bytes || current.local !== local || current.cloud !== cloud) return failed(stage);
    const retained = await snapshot(cloud, bytes, true);
    if (!retained || !unchanged(mounted, retained)) return failed(stage);

    // Electron accepts a path, not a file descriptor. Keep the original open
    // and perform the final local checks with no async gap before dispatch.
    if (!eligible(home, settings, current) || settings.read().cloudRoot !== cloudRoot ||
        !same(local, fs.realpathSync.native(local)) ||
        !unchanged(original, fs.fstatSync(handle.fd, { bigint: true })) ||
        !unchanged(original, fs.lstatSync(local, { bigint: true }))) return failed(stage);
    stage = 'trash';
    if (await trashItem(local) === false) return failed(stage);
    return { ok: true, bytes };
  } catch {
    return failed(stage);
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = { releaseCopy };
