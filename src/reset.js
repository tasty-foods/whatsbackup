'use strict';
// Clears the gallery from the command line.
//   npm run reset            -> remove welcome samples only
//   npm run reset -- --all   -> clear everything (local images + index)
const store = require('./store');
const { clearGallery } = require('./maintenance');
const all = process.argv.includes('--all');
store.ensureDirs();
if (!store.loadAll()) { console.error('The list of saved files could not be read. Nothing was removed.'); process.exit(1); }
const r = clearGallery({ all });
console.log(`Removed ${r.removed} record(s), deleted ${r.deleted} local image file(s). ${r.kept} kept.`);
