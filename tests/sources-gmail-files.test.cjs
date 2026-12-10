const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mime = require('../src/gmail/mime');
const files = require('../src/gmail/files');

test('Gmail: attachments that run on a double-click are stored as inert downloads; web pages keep their name', () => {
  for (const name of ['Order.lnk', 'Invoice-4021.pdf.exe', 'setup.MSI', 'tool.jar', 'disk.iso', 'run.wsf', 'x.reg'])
    assert.match(mime.safeName(name, 'application/octet-stream'), /\.download$/, name);
  assert.equal(mime.safeName('report.pdf', 'application/pdf'), 'report.pdf');
  assert.equal(mime.safeName('page.html', 'text/html'), 'page.html', 'the server already hands web pages out as downloads');
  assert.equal(mime.mediaKind('text/html', 'page.html'), 'document');
});

test('Gmail: a saved document carries the Windows "downloaded from the internet" mark', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gmail-mark-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = Buffer.from('%PDF-1.4 test').toString('base64url');
  const document = await files.saveAttachment({ data, directory: root, filename: 'a.pdf', limitBytes: 1024 * 1024 });
  await files.commitAttachment(document, undefined, { fromInternet: true });
  let mark = '';
  try { mark = fs.readFileSync(path.join(root, 'a.pdf') + ':Zone.Identifier', 'utf8'); } catch (_) { return t.skip('this drive keeps no download marks'); }
  assert.match(mark, /ZoneId=3/);
  const picture = await files.saveAttachment({ data, directory: root, filename: 'b.png', limitBytes: 1024 * 1024 });
  await files.commitAttachment(picture);
  assert.throws(() => fs.readFileSync(path.join(root, 'b.png') + ':Zone.Identifier'), 'pictures are not marked');
  fs.unlinkSync(document.temporary); fs.unlinkSync(picture.temporary);
});
