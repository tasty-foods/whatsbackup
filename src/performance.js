'use strict';
const os = require('node:os');
const { monitorEventLoopDelay } = require('node:perf_hooks');
// The monitor wakes the loop on every measurement, so run it only when the
// user opens the performance check. Concurrent requests share the sample.
let pending;
module.exports = function measurePerformance() {
  if (pending) return pending;
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  pending = new Promise(resolve => setTimeout(() => {
    lag.disable();
    resolve({
      engineMemoryMB: Math.round(process.memoryUsage().rss / 1048576),
      pcFreeMemoryMB: Math.round(os.freemem() / 1048576),
      pcTotalMemoryMB: Math.round(os.totalmem() / 1048576),
      loopP95Ms: Math.round(lag.percentile(95) / 1e6),
      loopMaxMs: Math.round(lag.max / 1e6),
      uptimeSeconds: Math.round(process.uptime()),
    });
  }, 500)).finally(() => { pending = null; });
  return pending;
};
