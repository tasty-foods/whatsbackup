'use strict';
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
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
module.exports = { inside, prepareParent, hashFile };
