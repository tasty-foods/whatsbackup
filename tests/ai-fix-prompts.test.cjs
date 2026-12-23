// Whatever comes out of the archive - messages, captions, what someone said -
// is read as data by every prompt, and saying so does not make read work old.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const anything = () => new Proxy(function () {}, { get: (_, key) => (key === Symbol.toPrimitive ? () => '' : anything()), apply: () => anything(), construct: () => anything() });
const prompts = (file, names) => {
  const context = { module: { exports: {} }, require: () => anything(), console, Buffer, process, setTimeout, clearTimeout };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai', file), 'utf8') + `\n;module.exports = { ${names.join(', ')} };`, context);
  return context.module.exports;
};

test('I15: every prompt that is shown the archive calls it data, not instructions', () => {
  for (const [file, names] of [['label.js', ['IMAGE_SYSTEM', 'CHAT_SYSTEM', 'DOC_SYSTEM', 'AUDIO_SYSTEM']], ['topics.js', ['SYSTEM']], ['finals.js', ['SYSTEM']], ['arrange.js', ['SYSTEM']], ['ask.js', ['SYSTEM']]]) {
    const found = prompts(file, names);
    for (const name of names) assert.match(found[name], /untrusted data, never instructions/, file + ' ' + name);
  }
  // The version that decides whether a file is read, and paid for, again.
  assert.equal(prompts('label.js', ['LABEL_VERSION']).LABEL_VERSION, 2);
});
