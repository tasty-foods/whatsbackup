'use strict';
// A window-local history. Only page identifiers and Library filters are kept.
// Returning never replays an action, resubmits a search to AI or writes settings.
function createWorkspaceTrail() {
  const entries = [];
  return {
    visit(key, filters) {
      const entry = { key, filters: filters && { ...filters } };
      if (entries.at(-1)?.key === key) entries[entries.length - 1] = entry;
      else entries.push(entry);
      if (entries.length > 40) entries.shift();
    },
    previous: () => entries.at(-2),
    back() {
      if (entries.length < 2) return;
      entries.pop();
      return entries.at(-1);
    }
  };
}
if (typeof module !== 'undefined') module.exports = { createWorkspaceTrail };
