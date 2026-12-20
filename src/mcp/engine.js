'use strict';
const shell = require('../shell');
let current;

function stop() {
  const previous = current;
  current = null;
  previous?.service?.close();
}

// Only the shell can start a listener. Its session identifier changes on
// every reconnect, including after a permission change or an engine restart.
async function configure(msg, port) {
  stop();
  if (msg.type !== 'mcp-start') return;
  const session = msg.session;
  const state = current = { session };
  const active = () => current === state;
  const send = data => { if (active()) process.parentPort.postMessage({ ...data, session }); };
  try {
    const service = await require('./server').listen({
      port, active, write: msg.write === true, phone: msg.phone === true,
      approve: async request => {
        const reply = await shell.request('mcp-approve', { session, request }, 55000);
        return active() && reply?.approved === true;
      },
      phoneRequest: async (action, input) => {
        const reply = await shell.request('mcp-phone', { session, action, input }, 22000);
        return active() ? reply?.result : null;
      },
      onUsed: name => send({ type: 'mcp-used', name }),
    });
    if (!active()) return service.close();
    state.service = service;
    send({ type: 'mcp-ready', url: service.url, secret: service.secret, count: service.count });
  } catch {
    send({ type: 'mcp-error' });
    if (active()) stop();
  }
}
module.exports = { configure, stop };
