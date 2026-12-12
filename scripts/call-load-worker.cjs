/* Dedicated Chromium worker. Control socket stays on loopback; use an SSH tunnel.
 * Run from an isolated test account, never on a production application host. */
const { chromium } = require('../frontend/node_modules/@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { browserArgs, integer, safeError, monitorHost } = require('./call-load-diagnostics.cjs');

const directory = path.resolve(__dirname, '../.local');
fs.mkdirSync(directory, { recursive: true });
const name = process.env.KVA_WORKER_NAME || 'worker-1';
if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) throw Error('Use a short anonymous KVA_WORKER_NAME');
const endpointFile = path.join(directory, `call-load-${name}.json`);
const monitorFile = path.join(directory, `call-load-${name}-host.json`);
const stopFile = path.join(directory, `call-load-${name}.stop`);
const port = integer('KVA_WORKER_PORT', 9791, 1024, 65535);
const clients = integer('KVA_WORKER_CLIENTS', 10, 1, 30);
const clientsPerBrowser = integer('KVA_WORKER_CLIENTS_PER_BROWSER', 1, 1, 30);
const browserCount = Math.ceil(clients / clientsPerBrowser);
if (port + browserCount - 1 > 65535) throw Error('Worker control port range exceeds 65535');
const seconds = integer('KVA_WORKER_SECONDS', 1200, 30, 7200);

(async () => {
  // Exclusive file creation prevents two workers with the same name overwriting control data.
  const file = fs.openSync(endpointFile, 'wx', 0o600);
  const servers = [];
  let timer,
    stopPoll,
    stopMonitor,
    stopping = false;
  let finish;
  const done = new Promise((resolve) => {
    finish = () => {
      stopping = true;
      resolve();
    };
  });
  const report = {
    machine: name,
    startedAt: new Date().toISOString(),
    logicalCpus: os.cpus().length,
    memoryMiB: Math.round(os.totalmem() / 1048576),
    samples: [],
  };
  const save = () => fs.writeFileSync(monitorFile, JSON.stringify(report, null, 2));
  process.once('SIGINT', finish);
  process.once('SIGTERM', finish);
  try {
    if (fs.existsSync(stopFile))
      throw Error('Remove the previous worker stop file before starting');
    // Check before starting Chromium: a failed server bind can otherwise leave
    // the browser process alive without a BrowserServer handle for cleanup.
    for (let index = 0; index < browserCount; index++) {
      await new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', () => reject(Error('Worker control port is already occupied')));
        probe.listen(port + index, '127.0.0.1', () => probe.close(resolve));
      });
    }
    for (let index = 0; index < browserCount; index++) {
      if (stopping) throw Error('Worker interrupted during startup');
      const server = await chromium.launchServer({
        host: '127.0.0.1',
        port: port + index,
        headless: true,
        args: browserArgs,
        timeout: 15000,
      });
      servers.push(server);
      server.once('close', finish);
    }
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          playwright: require('../frontend/node_modules/playwright/package.json').version,
          workers: servers.map((server, index) => ({
            machine: name,
            clients: Math.min(clientsPerBrowser, clients - index * clientsPerBrowser),
            wsEndpoint: server.wsEndpoint(),
          })),
        },
        null,
        2,
      ),
    );
    timer = setTimeout(finish, seconds * 1000);
    stopPoll = setInterval(() => {
      if (fs.existsSync(stopFile)) finish();
    }, 1000);
    stopMonitor = monitorHost((sample) => {
      report.samples.push(sample);
      save();
    });
    save();
    console.log(
      `Worker ${name}: ${browserCount} browsers, loopback ports ${port}..${port + browserCount - 1}; private plan: .local/${path.basename(endpointFile)}`,
    );
    console.log(`Lease: ${seconds}s. Stop with Ctrl+C or .local/${path.basename(stopFile)}`);
    await done;
  } finally {
    clearTimeout(timer);
    clearInterval(stopPoll);
    stopMonitor?.();
    process.removeListener('SIGINT', finish);
    process.removeListener('SIGTERM', finish);
    try {
      const closed = await Promise.allSettled(servers.map((server) => server.close()));
      if (closed.some((result) => result.status === 'rejected'))
        throw Error('A worker browser did not close normally');
    } finally {
      fs.closeSync(file);
      fs.unlinkSync(endpointFile);
      report.finishedAt = new Date().toISOString();
      save();
    }
    console.log(`Worker ${name} stopped; private endpoint removed`);
  }
})().catch((error) => {
  console.error(safeError(error));
  process.exitCode = 1;
});
