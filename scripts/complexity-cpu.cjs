// Preloaded (-r) by scripts/complexity-probe.mjs into the measured CLI: writes the CPU time of the whole
// process (user + system, worker threads included) in ms to GRAPH_IT_PROBE_CPU_OUT on exit.
// Worker threads inherit -r, so only the main thread writes.
const { isMainThread } = require('node:worker_threads');
const { writeFileSync } = require('node:fs');

const out = process.env.GRAPH_IT_PROBE_CPU_OUT;
if (isMainThread && out) {
  process.on('exit', () => {
    const usage = process.cpuUsage();
    writeFileSync(out, String((usage.user + usage.system) / 1000));
  });
}
