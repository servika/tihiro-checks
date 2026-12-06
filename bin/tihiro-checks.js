#!/usr/bin/env node
// The service's command line, as the image runs it (README.md):
//
//   tihiro-checks start                       the coordinator, and a worker on this machine
//   tihiro-checks worker <coordinator URL>    a worker only, joining a coordinator; its key in TIHIRO_CHECKS_WORKER_KEY
//   tihiro-checks client add <name> [--max-files N]
//                                             a key for a client, shown once
//   tihiro-checks worker add <name>           a key for a worker on another machine, shown once
//   tihiro-checks keys                        the keys there are, without the keys
//   tihiro-checks key remove <name>           take a key back
//   tihiro-checks maintenance on [--worker <name>] [reason]
//                                             no new batch (or, for a worker, no new file); what runs goes to its end
//   tihiro-checks maintenance off [--worker <name>]
//   tihiro-checks maintenance                 whether it is on, and what still runs
//
// Environment: TIHIRO_CHECKS_DATA (/data), TIHIRO_CHECKS_PORT (8480), TIHIRO_CHECKS_TLS_CERT and _TLS_KEY (PEM files,
// for HTTPS), TIHIRO_CHECKS_LOCAL_WORKER=off (a coordinator without a worker), TIHIRO_CHECKS_WORKER_NAME.
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../src/coordinator/store.js';
import { startCoordinator } from '../src/coordinator/server.js';
import { dockerCli } from '../src/worker/docker.js';
import { machineName, startWorker } from '../src/worker/worker.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const DATA = process.env.TIHIRO_CHECKS_DATA ?? '/data';
const IMAGES = path.join(ROOT, 'images');

/**
 * Open the coordinator's state in the data folder
 * @returns {ReturnType<typeof openStore>} It
 */
function store() {
  fs.mkdirSync(DATA, { recursive: true });
  return openStore(path.join(DATA, 'coordinator.db'));
}

/**
 * Stop with a message
 * @param {string} message - What is wrong
 * @returns {never} Never returns
 */
function fail(message) {
  console.error(`tihiro-checks: ${message}`);
  process.exit(64);
}

/**
 * A holder's name from the command line
 * @param {string|undefined} name - It
 * @returns {string} It, when it is one
 */
function holderName(name) {
  if (!name || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) {
    fail('a name is 1-63 of a-z, 0-9, ., _ and -');
  }
  return /** @type {string} */ (name);
}

/**
 * Start the coordinator, and a worker beside it unless told not to
 * @returns {Promise<void>} Never ends on its own
 */
async function start() {
  const state = store();
  const port = Number(process.env.TIHIRO_CHECKS_PORT ?? 8480);
  const cert = process.env.TIHIRO_CHECKS_TLS_CERT;
  const tlsKey = process.env.TIHIRO_CHECKS_TLS_KEY;
  const coordinator = await startCoordinator({
    store: state,
    dataDir: path.join(DATA, 'coordinator'),
    version: VERSION,
    port,
    ...(cert && tlsKey ? { tls: { cert, key: tlsKey } } : {})
  });
  console.log(`tihiro-checks ${VERSION}: the coordinator listens on ${cert ? 'https' : 'http'}://0.0.0.0:${coordinator.port}`);
  if (!state.keys().some((key) => key.role === 'client')) {
    const key = state.addKey('client', 'default');
    console.log(
      [
        '',
        'The first client key, shown once. Give it to a client with the address of this machine:',
        `  TIHIRO_CHECKS_URL=${cert ? 'https' : 'http'}://<this machine>:${coordinator.port}`,
        `  key: ${key}`,
        'More: docker exec <container> tihiro-checks client add <name>',
        ''
      ].join('\n')
    );
  }
  if (process.env.TIHIRO_CHECKS_LOCAL_WORKER !== 'off') {
    const name = `local-${process.env.TIHIRO_CHECKS_WORKER_NAME ?? machineName()}`.slice(0, 63);
    startWorker({
      url: `${cert ? 'https' : 'http'}://127.0.0.1:${coordinator.port}`,
      key: state.renewKey('worker', name),
      name,
      dataDir: path.join(DATA, 'worker'),
      imagesDir: IMAGES,
      docker: dockerCli()
    });
  }
}

/**
 * Start a worker that joins a coordinator
 * @param {string|undefined} url - The coordinator
 * @returns {void}
 */
function join(url) {
  if (!url || !/^https?:\/\/[^\s/]+\/?$/.test(url)) {
    fail('worker <coordinator URL>, such as http://192.168.1.10:8480');
  }
  const key = process.env.TIHIRO_CHECKS_WORKER_KEY ?? '';
  if (!key.startsWith('tcw_')) {
    fail('TIHIRO_CHECKS_WORKER_KEY is a worker key: tihiro-checks worker add <name> on the coordinator gives one');
  }
  const name = process.env.TIHIRO_CHECKS_WORKER_NAME ?? machineName();
  console.log(`tihiro-checks ${VERSION}: worker ${name} joins ${url}`);
  startWorker({
    url: String(url).replace(/\/$/, ''),
    key,
    name,
    dataDir: path.join(DATA, 'worker'),
    imagesDir: IMAGES,
    docker: dockerCli()
  });
}

/**
 * Put the service or a worker in maintenance, take it out, or say how it stands
 * @param {string|undefined} action - on, off, or none to ask
 * @param {string[]} rest - [--worker <name>] and the reason
 * @returns {void}
 */
function maintenance(action, rest) {
  const state = store();
  const at = rest.indexOf('--worker');
  const worker = at === -1 ? null : holderName(rest[at + 1]);
  const words = at === -1 ? rest : [...rest.slice(0, at), ...rest.slice(at + 2)];
  const what = worker === null ? 'the service' : `worker ${worker}`;
  if (action === 'on') {
    const reason = words.join(' ').trim().slice(0, 200) || 'maintenance';
    state.setMaintenance(worker, reason);
    console.log(`${what} is in maintenance (${reason}): ${worker === null ? 'no new batch is taken' : 'it takes no new file'}; what runs goes to its end.`);
  } else if (action === 'off') {
    state.setMaintenance(worker, null);
    console.log(`${what} is back at work.`);
  } else if (action === undefined) {
    const on = state.maintenance();
    console.log(on ? `the service: in maintenance since ${new Date(on.since).toISOString()} (${on.reason})` : 'the service: at work');
    for (const name of state.workersInMaintenance()) {
      console.log(`worker ${name}: in maintenance`);
    }
    const { queued, running } = state.status();
    console.log(`${queued} waiting, ${running} running${on && queued + running === 0 ? ': drained, safe to restart' : ''}`);
  } else {
    fail('maintenance on [--worker <name>] [reason] | maintenance off [--worker <name>] | maintenance');
  }
}

const [command, sub, ...rest] = process.argv.slice(2);
if (command === 'start') {
  await start();
} else if (command === 'worker' && sub === 'add') {
  const name = holderName(rest[0]);
  console.log(store().addKey('worker', name));
  console.error(`A worker key for ${name}. On its machine: TIHIRO_CHECKS_WORKER_NAME=${name} TIHIRO_CHECKS_WORKER_KEY=<key> tihiro-checks worker <URL>`);
} else if (command === 'worker') {
  join(sub);
} else if (command === 'client' && sub === 'add') {
  const name = holderName(rest[0]);
  const at = rest.indexOf('--max-files');
  const maxFiles = at === -1 ? 1000 : Number.parseInt(rest[at + 1] ?? '', 10);
  if (!Number.isInteger(maxFiles) || maxFiles < 1) {
    fail('--max-files is a whole number above 0');
  }
  console.log(store().addKey('client', name, maxFiles));
  console.error(`A client key for ${name}, shown once.`);
} else if (command === 'keys') {
  for (const key of store().keys()) {
    console.log(`${key.role}\t${key.name}\t${key.role === 'client' ? `max ${key.maxFiles} files` : ''}\t${new Date(key.created).toISOString()}`);
  }
} else if (command === 'key' && sub === 'remove') {
  const name = holderName(rest[0]);
  if (!store().removeKey(name)) {
    fail(`there is no key of ${name}`);
  }
  console.log(`The key of ${name} no longer works.`);
} else if (command === 'maintenance') {
  maintenance(sub, rest);
} else {
  fail('start | worker <URL> | client add <name> [--max-files N] | worker add <name> | keys | key remove <name> | maintenance [on|off]');
}
