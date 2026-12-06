import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { keyIn } from './keys.js';
import { readBatchRequest, STACKS } from '../shared/tools.js';
import { MOST_OPEN_BATCHES } from './store.js';

/**
 * The coordinator's HTTP API. A client creates a batch, sends its source, follows its log and takes each file's
 * reports; a worker takes files, fetches a batch's source, and gives back each file's log and reports. Every request
 * but /v1/health carries a key (`Authorization: Bearer <key>`), and a client sees only its own batches.
 *
 *   GET    /v1/health                          no key: {ok, version}
 *   GET    /v1/whoami                          {role, name}
 *   GET    /v1/status                          the workers and the queue's size
 *   POST   /v1/batches                         {product, stack, fileTimeoutSeconds, files} -> {id}
 *   PUT    /v1/batches/:id/source              the source, a tar -> 204; the batch is queued
 *   GET    /v1/batches/:id                     the batch and each of its files
 *   GET    /v1/batches/:id/log?after=N&wait=S  the log's lines after N, waiting up to S seconds for one
 *   GET    /v1/batches/:id/files/:idx/reports  a file's reports/, gzipped tar; 204 when it wrote none
 *   GET    /v1/batches/:id/files/:idx/log      a file's output
 *   POST   /v1/batches/:id/stop                stop it -> 204
 *   DELETE /v1/batches/:id                     stop it and remove all it holds -> 204
 *
 *   POST   /v1/work/claim                      worker: {count, stacks} -> {files}
 *   POST   /v1/work/heartbeat                  worker: {running: [{batch, idx}]} -> {stop: [{batch, idx}]}
 *   GET    /v1/work/batches/:id/source         worker: the source
 *   PUT    /v1/work/files/:id/:idx/log         worker: a file's output
 *   PUT    /v1/work/files/:id/:idx/reports     worker: a file's reports/, gzipped tar
 *   POST   /v1/work/files/:id/:idx/end         worker: {exitCode, seconds} -> {kept}
 */

/** The version of the API, in /v1/health; a client refuses another major. */
export const API_VERSION = '1.0.0';

/** Limits of what comes in, bytes. */
export const LIMITS = Object.freeze({
  json: 4 * 1024 * 1024,
  source: 512 * 1024 * 1024,
  log: 16 * 1024 * 1024,
  reports: 256 * 1024 * 1024
});

/** The longest a client waits for a line of the log, seconds. */
const MOST_WAIT_SECONDS = 30;

/** An error with the HTTP status to answer. */
class HttpError extends Error {
  /**
   * @param {number} status - The status
   * @param {string} message - What to tell
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Answer with JSON
 * @param {http.ServerResponse} res - The answer
 * @param {number} status - Its status
 * @param {unknown} body - What to send
 * @returns {void}
 */
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/**
 * Read a JSON body
 * @param {http.IncomingMessage} req - The request
 * @returns {Promise<any>} What it holds
 * @throws {HttpError} 413 when too large, 400 when not JSON
 */
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > LIMITS.json) {
      throw new HttpError(413, 'the body is too large');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'the body is not JSON');
  }
}

/**
 * Write a body to a file, no more than a limit
 * @param {http.IncomingMessage} req - The request
 * @param {string} file - Where it goes
 * @param {number} limit - The most bytes
 * @returns {Promise<number>} Its size
 * @throws {HttpError} 413 when over the limit, 400 when empty
 */
async function readToFile(req, file, limit) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) {
    throw new HttpError(413, `the body is over ${limit} bytes`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.part`;
  let size = 0;
  try {
    await pipeline(
      req,
      async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > limit) {
            throw new HttpError(413, `the body is over ${limit} bytes`);
          }
          yield chunk;
        }
      },
      fs.createWriteStream(partial)
    );
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
  fs.renameSync(partial, file);
  return size;
}

/**
 * Send a file, or 204 when there is none
 * @param {http.ServerResponse} res - The answer
 * @param {string} file - The file
 * @param {string} type - Its content type
 * @returns {Promise<void>} When sent
 */
async function sendFile(res, file, type) {
  if (!fs.existsSync(file)) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': type, 'content-length': fs.statSync(file).size });
  await pipeline(fs.createReadStream(file), res);
}

/**
 * The coordinator's request handler
 * @param {Object} options - What it works with
 * @param {ReturnType<typeof import('./store.js').openStore>} options.store - The state
 * @param {string} options.dataDir - Where sources and reports are kept
 * @param {string} options.version - The service's version
 * @returns {(req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>} The handler
 */
export function coordinatorHandler({ store, dataDir, version }) {
  const batchDir = (/** @type {string} */ id) => path.join(dataDir, 'batches', id);
  const fileDir = (/** @type {string} */ id, /** @type {number} */ idx) => path.join(batchDir(id), 'files', String(idx));

  /**
   * The batch a client may see
   * @param {string} id - Its id
   * @param {string} client - The client
   * @returns {NonNullable<ReturnType<typeof store.batch>>} It
   * @throws {HttpError} 404 when there is no such batch of the client's
   */
  const ownBatch = (id, client) => {
    const batch = store.batch(id, client);
    if (!batch) {
      throw new HttpError(404, 'there is no such batch');
    }
    return batch;
  };

  /**
   * A file's place, from the path
   * @param {string} id - The batch
   * @param {string} idx - The file's place, as text
   * @returns {number} It
   * @throws {HttpError} 404 when the batch has no such file
   */
  const fileIndex = (id, idx) => {
    const value = Number(idx);
    const batch = store.batch(id, null);
    if (!batch || !Number.isInteger(value) || value < 0 || value >= batch.total) {
      throw new HttpError(404, 'there is no such file');
    }
    return value;
  };

  /**
   * A worker's file, when the worker holds it
   * @param {string} worker - The worker
   * @param {string} id - The batch
   * @param {string} idx - The file
   * @returns {number} Its place
   * @throws {HttpError} 409 when the worker does not hold it
   */
  const heldFile = (worker, id, idx) => {
    const value = fileIndex(id, idx);
    const file = store.files(id)[value];
    if (file.state !== 'running' || file.worker !== worker) {
      throw new HttpError(409, 'the file is not this worker\'s');
    }
    return value;
  };

  /** @type {[string, RegExp, 'client'|'worker'|'any', (match: string[], req: http.IncomingMessage, res: http.ServerResponse, who: {role: string, name: string}) => Promise<void>|void][]} */
  const routes = [
    ['GET', /^\/v1\/whoami$/, 'any', (_m, _req, res, who) => json(res, 200, { role: who.role, name: who.name })],
    [
      'GET',
      /^\/v1\/status$/,
      'any',
      (_m, _req, res) =>
        json(res, 200, { ...store.status(), maintenance: store.maintenance(), workersInMaintenance: store.workersInMaintenance() })
    ],
    [
      'POST',
      /^\/v1\/batches$/,
      'client',
      async (_m, req, res, who) => {
        const maintenance = store.maintenance();
        if (maintenance) {
          throw new HttpError(503, `the service is in maintenance and takes no new batch: ${maintenance.reason}`);
        }
        if (store.openBatches(who.name) >= MOST_OPEN_BATCHES) {
          throw new HttpError(429, `${MOST_OPEN_BATCHES} batches of yours have not ended yet: send this one when one has`);
        }
        let request;
        try {
          request = readBatchRequest(await readJson(req));
        } catch (error) {
          throw error instanceof HttpError ? error : new HttpError(400, /** @type {Error} */ (error).message);
        }
        json(res, 201, { id: store.createBatch(who.name, request) });
      }
    ],
    [
      'PUT',
      /^\/v1\/batches\/([0-9a-f]{16})\/source$/,
      'client',
      async ([, id], req, res, who) => {
        if (ownBatch(id, who.name).state !== 'uploading') {
          throw new HttpError(409, 'the batch has its source already');
        }
        const size = await readToFile(req, path.join(batchDir(id), 'source.tar'), LIMITS.source);
        if (size === 0) {
          throw new HttpError(400, 'the source is empty');
        }
        store.sourceArrived(id);
        res.writeHead(204);
        res.end();
      }
    ],
    [
      'GET',
      /^\/v1\/batches\/([0-9a-f]{16})$/,
      'client',
      ([, id], _req, res, who) =>
        json(res, 200, { ...ownBatch(id, who.name), outlook: store.outlook(id), files: store.files(id) })
    ],
    [
      'GET',
      /^\/v1\/batches\/([0-9a-f]{16})\/log$/,
      'client',
      async ([, id], req, res, who) => {
        ownBatch(id, who.name);
        const query = new URL(req.url ?? '', 'http://x').searchParams;
        const after = Math.max(0, Number.parseInt(query.get('after') ?? '0', 10) || 0);
        const waitMs = Math.min(MOST_WAIT_SECONDS, Math.max(0, Number(query.get('wait') ?? 0) || 0)) * 1000;
        const until = Date.now() + waitMs;
        const ended = () => ['done', 'stopped'].includes(ownBatch(id, who.name).state);
        let lines = store.logAfter(id, after);
        while (lines.length === 0 && Date.now() < until && !res.destroyed && !ended()) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          lines = store.logAfter(id, after);
        }
        const batch = ownBatch(id, who.name);
        json(res, 200, { lines, state: batch.state, done: batch.done, total: batch.total });
      }
    ],
    [
      'GET',
      /^\/v1\/batches\/([0-9a-f]{16})\/files\/(\d{1,5})\/(reports|log)$/,
      'client',
      async ([, id, idx, what], _req, res, who) => {
        ownBatch(id, who.name);
        const dir = fileDir(id, fileIndex(id, idx));
        await (what === 'reports'
          ? sendFile(res, path.join(dir, 'reports.tar.gz'), 'application/gzip')
          : sendFile(res, path.join(dir, 'log'), 'text/plain; charset=utf-8'));
      }
    ],
    [
      'POST',
      /^\/v1\/batches\/([0-9a-f]{16})\/stop$/,
      'client',
      ([, id], _req, res, who) => {
        ownBatch(id, who.name);
        store.stopBatch(id);
        res.writeHead(204);
        res.end();
      }
    ],
    [
      'DELETE',
      /^\/v1\/batches\/([0-9a-f]{16})$/,
      'client',
      ([, id], _req, res, who) => {
        ownBatch(id, who.name);
        store.stopBatch(id);
        store.forgetBatch(id);
        fs.rmSync(batchDir(id), { recursive: true, force: true });
        res.writeHead(204);
        res.end();
      }
    ],
    [
      'POST',
      /^\/v1\/work\/claim$/,
      'worker',
      async (_m, req, res, who) => {
        const body = await readJson(req);
        const count = Math.min(64, Math.max(0, Number.parseInt(body.count, 10) || 0));
        const stacks = Array.isArray(body.stacks) ? body.stacks.filter((/** @type {unknown} */ one) => STACKS.includes(String(one))) : [];
        json(res, 200, { files: store.claim(who.name, count, stacks) });
      }
    ],
    [
      'POST',
      /^\/v1\/work\/heartbeat$/,
      'worker',
      async (_m, req, res, who) => {
        const body = await readJson(req);
        const running = (Array.isArray(body.running) ? body.running : [])
          .filter((/** @type {any} */ one) => /^[0-9a-f]{16}$/.test(String(one?.batch)) && Number.isInteger(one?.idx))
          .slice(0, 1000)
          .map((/** @type {any} */ one) => ({ batch: String(one.batch), idx: Number(one.idx) }));
        json(res, 200, { stop: store.heartbeat(who.name, running) });
      }
    ],
    [
      'GET',
      /^\/v1\/work\/batches\/([0-9a-f]{16})\/source$/,
      'worker',
      async ([, id], _req, res) => {
        if (!store.batch(id, null)) {
          throw new HttpError(404, 'there is no such batch');
        }
        await sendFile(res, path.join(batchDir(id), 'source.tar'), 'application/x-tar');
      }
    ],
    [
      'PUT',
      /^\/v1\/work\/files\/([0-9a-f]{16})\/(\d{1,5})\/(reports|log)$/,
      'worker',
      async ([, id, idx, what], req, res, who) => {
        const dir = fileDir(id, heldFile(who.name, id, idx));
        await (what === 'reports'
          ? readToFile(req, path.join(dir, 'reports.tar.gz'), LIMITS.reports)
          : readToFile(req, path.join(dir, 'log'), LIMITS.log));
        res.writeHead(204);
        res.end();
      }
    ],
    [
      'POST',
      /^\/v1\/work\/files\/([0-9a-f]{16})\/(\d{1,5})\/end$/,
      'worker',
      async ([, id, idx], req, res, who) => {
        const body = await readJson(req);
        const exitCode = Number.parseInt(body.exitCode, 10);
        const seconds = Math.max(0, Number.parseInt(body.seconds, 10) || 0);
        if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
          throw new HttpError(400, 'exitCode is 0-255');
        }
        const value = fileIndex(id, idx);
        json(res, 200, { kept: store.fileEnded(who.name, id, value, exitCode, seconds) });
      }
    ]
  ];

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        json(res, 200, { ok: true, api: API_VERSION, version, maintenance: store.maintenance() });
        return;
      }
      const key = keyIn(req.headers.authorization);
      const who = key ? store.whoIs(key) : null;
      if (!who) {
        throw new HttpError(401, 'a key is needed: Authorization: Bearer <key>');
      }
      const paths = routes.filter(([, pattern]) => pattern.test(url.pathname));
      const route = paths.find(([method]) => method === req.method);
      if (!route) {
        throw new HttpError(paths.length > 0 ? 405 : 404, paths.length > 0 ? 'not that method' : 'there is no such path');
      }
      const [, pattern, role, handle] = route;
      if (role !== 'any' && role !== who.role) {
        throw new HttpError(403, `this is for a ${role}`);
      }
      await handle(/** @type {string[]} */ (pattern.exec(url.pathname)), req, res, who);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) {
        console.error(error);
      }
      if (!res.headersSent) {
        json(res, status, { error: status === 500 ? 'the coordinator failed' : /** @type {Error} */ (error).message });
      } else {
        res.destroy();
      }
    }
  };
}

/** How often the queue's state is looked at for the log, and the longest it goes unsaid. */
const QUEUE_LOG = Object.freeze({ everyMs: 15_000, quietMs: 5 * 60_000 });

/**
 * The queue's state in one line for the log: what waits and runs in all, each batch, and each worker
 * @param {ReturnType<typeof import('./store.js').openStore>} store - The state
 * @param {number} now - The time
 * @returns {string} The line
 */
export function queueLine(store, now = Date.now()) {
  const batches = store.activeBatches();
  const { workers } = store.status();
  const maintenance = store.maintenance();
  const resting = new Set(store.workersInMaintenance());
  const sum = (/** @type {'queued'|'running'} */ key) => batches.reduce((all, batch) => all + Number(batch[key]), 0);
  const each = batches.map((batch) => {
    const estimate = store.outlook(batch.id)?.estimateSeconds ?? null;
    return `${batch.product} (${batch.client}) ${batch.ended}/${batch.total} ended, ${batch.running} running, ${batch.queued} waiting${batch.state === 'uploading' ? ', source not yet in' : ''}${estimate === null ? '' : `, about ${Math.ceil(estimate / 60)} min left`}`;
  });
  const seen = workers.map(
    (worker) =>
      `${worker.name} ${worker.running} running${resting.has(worker.name) ? (worker.running === 0 ? ', in maintenance, drained' : ', in maintenance, draining') : ''}, seen ${Math.round((now - worker.seen) / 1000)}s ago`
  );
  const drained = sum('queued') + sum('running') === 0;
  return [
    `[queue] ${sum('queued')} waiting, ${sum('running')} running in ${batches.length} batch(es)`,
    ...(maintenance
      ? [`MAINTENANCE (${maintenance.reason}): no new batches; ${drained ? 'drained, safe to restart' : 'draining'}`]
      : []),
    ...(each.length > 0 ? [`batches: ${each.join('; ')}`] : []),
    ...(seen.length > 0 ? [`workers: ${seen.join('; ')}`] : [])
  ].join(' | ');
}

/**
 * Start the coordinator
 * @param {Object} options - What it works with
 * @param {ReturnType<typeof import('./store.js').openStore>} options.store - The state
 * @param {string} options.dataDir - Where sources and reports are kept
 * @param {string} options.version - The service's version
 * @param {number} options.port - Where it listens
 * @param {string} [options.host] - On which address
 * @param {{cert: string, key: string}} [options.tls] - PEM files, for HTTPS
 * @param {(line: string) => void} [options.say] - Where the queue's state goes
 * @returns {Promise<{server: http.Server, port: number, close: () => Promise<void>}>} The server
 */
export async function startCoordinator({ store, dataDir, version, port, host = '0.0.0.0', tls, say = console.log }) {
  const handler = coordinatorHandler({ store, dataDir, version });
  const server = tls
    ? https.createServer({ cert: fs.readFileSync(tls.cert), key: fs.readFileSync(tls.key) }, handler)
    : http.createServer(handler);
  // A source can take minutes to arrive; a stalled one is cut after this long without a byte.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.setTimeout(10 * 60_000);
  const reaper = setInterval(() => {
    const { expired } = store.reap();
    for (const id of expired) {
      store.forgetBatch(id);
      fs.rmSync(path.join(dataDir, 'batches', id), { recursive: true, force: true });
    }
  }, 30_000);
  reaper.unref();
  // The queue's state, when it changed and at least every few minutes, so the log says what waits and what runs.
  let said = { line: '', at: 0 };
  const queueLog = setInterval(() => {
    const line = queueLine(store);
    const counts = line.replace(/seen \d+s ago/g, '');
    if (counts !== said.line || Date.now() - said.at >= QUEUE_LOG.quietMs) {
      say(line);
      said = { line: counts, at: Date.now() };
    }
  }, QUEUE_LOG.everyMs);
  queueLog.unref();
  await new Promise((resolve) => server.listen(port, host, () => resolve(undefined)));
  const address = server.address();
  return {
    server,
    port: typeof address === 'object' && address ? address.port : port,
    close: () =>
      new Promise((resolve) => {
        clearInterval(reaper);
        clearInterval(queueLog);
        server.closeAllConnections?.();
        server.close(() => resolve(undefined));
      })
  };
}
