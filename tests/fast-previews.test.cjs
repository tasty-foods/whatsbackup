'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const sharp = require('sharp');

test('file cards share probes, use existing posters offline and decode camera and document videos', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-card-preview-'));
  t.after(() => fs.rm(home, { recursive:true, force:true }));
  process.env.WB_HOME = home;
  delete process.env.WA_CLOUD_DIR;
  const files = require('../src/content/files');
  const cfg = require('../src/config');
  const imaging = require('../src/imaging');
  await fs.mkdir(cfg.FILES_DIR, {recursive:true});
  await fs.mkdir(cfg.LOCAL_VIDEO_DIR, {recursive:true});
  const prior = { id:'prior', kind:'video', filename:'prior.mp4', size:1 };
  const offline = path.join(home, 'previous.jpg');
  let probes = 0;
  const lookup = async () => { probes++; return offline; };
  const hits = await Promise.all(Array.from({length:20}, () => files.thumbnail(prior, false, lookup)));
  assert.ok(hits.every(file => file === offline));
  assert.equal(probes, 1);
  assert.equal(await imaging.cachedThumbnailAsync(prior.id), null);
  const legacy = path.join(imaging.THUMB_DIR, crypto.createHash('sha1').update(prior.id).digest('hex').slice(0, 24) + '.jpg');
  await fs.mkdir(imaging.THUMB_DIR, {recursive:true});
  await sharp({create:{width:44, height:23, channels:3, background:'#345'}}).jpeg().toFile(legacy);
  assert.equal(await files.thumbnail(prior, false, imaging.cachedThumbnailAsync), legacy);

  const formats = {mp4:'mpeg4', '3gp':'mpeg4', avi:'mpeg4', mkv:'mpeg4', wmv:'wmv2', mpg:'mpeg1video', mpeg:'mpeg1video'};
  for (const [ext, codec] of Object.entries(formats)) {
    const record = { id:'test-'+ext, filename:'sample.'+ext, kind:ext === 'mp4' ? 'video' : 'document' };
    const file = path.join(record.kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.FILES_DIR, record.filename);
    await execFile(require('ffmpeg-static'), ['-hide_banner','-nostdin','-filter_threads','1','-f','lavfi','-i',
      'testsrc=size=320x240:rate=25','-t','0.24','-threads','1','-c:v',codec,file], {windowsHide:true, timeout:20000});
    record.size = (await fs.stat(file)).size;
    const poster = await files.thumbnail(record);
    assert.ok(poster, ext);
    const info = await sharp(poster).metadata();
    assert.equal(info.format, 'jpeg');
    assert.ok(Math.max(info.width,info.height) <= 440);
    await fs.unlink(file);
    assert.equal(await files.thumbnail(record, false, lookup), poster);
    assert.equal(probes, 1);
    await files.dropThumbnails(record);
    await assert.rejects(fs.access(poster));
  }

  const sheet = {id:'table',kind:'document',filename:'table.csv'};
  await fs.writeFile(path.join(cfg.FILES_DIR, sheet.filename), 'Item,Quantity\r\n' + '"Coffee, ground",5\r\n'.repeat(18000));
  const compact = await files.documentPreview(sheet, true);
  assert.equal(compact.truncated, true);
  assert.equal(compact.chunks[0].rows.length, 7);
  assert.deepEqual(compact.chunks[0].rows[1], ['Coffee, ground', '5']);
  assert.equal((await files.documentPreview(sheet, false)).chunks[0].rows.length, 1500);
});
