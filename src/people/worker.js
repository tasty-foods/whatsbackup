'use strict';
const { parentPort } = require('node:worker_threads');
const vision = require('./vision');

let models;
parentPort.on('message', async bytes => {
  try { models ||= await vision.init(); }
  catch { return parentPort.postMessage({ failed: true }); }
  try {
    parentPort.postMessage({ faces: await vision.detect(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), models) });
  } catch { parentPort.postMessage({ skipped: true }); }
});
