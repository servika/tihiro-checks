import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

/**
 * The client of a tihiro-checks service: send a product's code and a batch of files to mutate, follow it, and take
 * each file's reports back as it ends. It needs Node 24 and tar, and nothing else.
 *
 *   import { checksClient, runBatch } from 'tihiro-checks/client';
 *   const client = checksClient({ url: process.env.TIHIRO_CHECKS_URL, key: process.env.TIHIRO_CHECKS_KEY });
 *   const { results } = await runBatch({ client, cwd, product, stack: 'node', fileTimeoutSeconds: 1800,
 *     files: ['package.json', 'package-lock.json', ...], entries: [{ file, tool: 'stryker-js', config }] });
 */

/** The major version of the API this client speaks. */
const API_MAJOR = 1;

/** How a call is tried again while the service does not answer. */
const RETRY = Object.freeze({ waitMs: 15_000, tries: 240 });

/** The longest the service holds a call for the log, seconds. */
const LOG_WAIT_SECONDS = 25;

/** The most a file's reports may be, bytes. */
const MOST_REPORT_BYTES = 256 * 1024 * 1024;

/** An answer the service gave on purpose: not tried again. */
export class ChecksError extends Error {
  /**
   * @param {number} status - The HTTP status
   * @param {string} message - What the service said
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * A pause
 * @param {number} ms - How long
 * @returns {Promise<void>} After it
 */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @typedef {Object} ChecksClient
 * @property {string} url - The service
 * @property {() => Promise<{ok: boolean, api: string, version: string, maintenance?: {reason: string, since: number}|null}>}
 *   health - Whether it is there, which, and whether it is in maintenance (then create is refused with 503)
 * @property {() => Promise<{role: string, name: string}>} whoami - Whose the key is
 * @property {(batch: {product: string, stack: string, fileTimeoutSeconds: number,
 *   files: {file: string, tool: string, config: string, output?: string}[]}) => Promise<string>} create - A batch,
 *   waiting for its source; its id
 * @property {(id: string, source: NodeJS.ReadableStream) => Promise<void>} upload - Its source, a tar
 * @property {(id: string) => Promise<any>} batch - A batch, its files, and its outlook: {filesLeft, clientsSharing,
 *   slots, averageFileSeconds, estimateSeconds}, the estimate null while no file of its stack has ended
 * @property {(id: string, after: number, waitSeconds?: number) => Promise<{lines: {seq: number, line: string}[],
 *   state: string, done: number, total: number}>} log - The lines of its log after one
 * @property {(id: string, idx: number) => Promise<Buffer>} reports - A file's reports/, gzipped tar; empty when none
 * @property {(id: string, idx: number) => Promise<string>} fileLog - A file's output
 * @property {(id: string) => Promise<void>} stop - Stop a batch
 * @property {(id: string) => Promise<void>} forget - Remove a batch and all it holds
 */

/**
 * A client of the service
 * @param {Object} options - Where and as whom
 * @param {string} options.url - The service, such as http://192.168.1.10:8480
 * @param {string} options.key - The client's key
 * @param {typeof fetch} [options.fetchFn] - HTTP
 * @param {(ms: number) => Promise<void>} [options.wait] - A pause between tries
 * @param {{waitMs: number, tries: number}} [options.retry] - How a call is tried again
 * @returns {ChecksClient} It
 * @throws {Error} When the address or the key is not one
 */
export function checksClient({ url, key, fetchFn = fetch, wait = pause, retry = RETRY }) {
  if (!/^https?:\/\/[^\s/]+\/?$/.test(url ?? '')) {
    throw new Error('the service is an address such as http://host:8480');
  }
  if (!/^tck_\S{20,}$/.test(key ?? '')) {
    throw new Error('the key is a client key, tck_...');
  }
  const base = url.replace(/\/$/, '');

  /**
   * Call the service, again while it does not answer
   * @param {string} method - The method
   * @param {string} route - The path
   * @param {{json?: unknown, body?: any, raw?: boolean, once?: boolean}} [options] - JSON or a stream to send; the
   *   answer as bytes; one try only
   * @returns {Promise<any>} The JSON, or the bytes
   * @throws {ChecksError} When the service refuses
   */
  const call = async (method, route, { json, body, raw = false, once = false } = {}) => {
    for (let tries = 1; ; tries += 1) {
      try {
        const response = await fetchFn(`${base}${route}`, {
          method,
          headers: { authorization: `Bearer ${key}`, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
          body: json === undefined ? body : JSON.stringify(json),
          ...(body ? { duplex: 'half' } : {})
        });
        if (response.status >= 500 && !once && tries < retry.tries) {
          await wait(retry.waitMs);
          continue;
        }
        if (!response.ok) {
          const told = await response.text();
          let message = told;
          try {
            message = JSON.parse(told).error ?? told;
          } catch {
            // A proxy's page, say: as it is.
          }
          throw new ChecksError(response.status, `${method} ${route}: ${response.status} ${message}`.trim());
        }
        if (raw) {
          return Buffer.from(await response.arrayBuffer());
        }
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      } catch (error) {
        if (error instanceof ChecksError || once || tries >= retry.tries) {
          throw error;
        }
        await wait(retry.waitMs);
      }
    }
  };

  return {
    url: base,
    async health() {
      const response = await fetchFn(`${base}/v1/health`);
      const answer = await response.json();
      if (Number(String(answer.api).split('.')[0]) !== API_MAJOR) {
        throw new ChecksError(426, `the service speaks API ${answer.api}, this client ${API_MAJOR}.x`);
      }
      return answer;
    },
    whoami: () => call('GET', '/v1/whoami', { once: true }),
    create: async (batch) => (await call('POST', '/v1/batches', { json: batch, once: true })).id,
    upload: async (id, source) => {
      await call('PUT', `/v1/batches/${id}/source`, { body: Readable.toWeb(/** @type {any} */ (source)), once: true });
    },
    batch: (id) => call('GET', `/v1/batches/${id}`),
    log: (id, after, waitSeconds = LOG_WAIT_SECONDS) => call('GET', `/v1/batches/${id}/log?after=${after}&wait=${waitSeconds}`),
    reports: (id, idx) => call('GET', `/v1/batches/${id}/files/${idx}/reports`, { raw: true }),
    fileLog: async (id, idx) => (await call('GET', `/v1/batches/${id}/files/${idx}/log`, { raw: true })).toString('utf8'),
    stop: async (id) => {
      await call('POST', `/v1/batches/${id}/stop`);
    },
    forget: async (id) => {
      await call('DELETE', `/v1/batches/${id}`);
    }
  };
}

/**
 * A tar of some files of a folder, as a stream
 * @param {string} cwd - The folder
 * @param {string[]} files - The files, relative to it
 * @returns {NodeJS.ReadableStream} The tar
 */
export function packFiles(cwd, files) {
  // COPYFILE_DISABLE keeps the macOS tar from adding a ._ file of attributes beside each one.
  const tar = spawn('tar', ['--null', '-T', '-', '-cf', '-'], {
    cwd,
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: ['pipe', 'pipe', 'ignore']
  });
  tar.stdin.end(files.map((file) => `${file}\0`).join(''));
  return tar.stdout;
}

/**
 * Run a program and take what it says
 * @param {string} program - The program
 * @param {string[]} args - Its arguments
 * @returns {Promise<{code: number|null, stdout: string, stderr: string}>} How it ended
 */
function capture(program, args) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
    });
    child.on('error', (error) => resolve({ code: null, stdout, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Whether a tar's listing holds only files and folders under reports/, without a step up
 * @param {string} listing - `tar -tzvf`, one line an entry
 * @param {string} names - `tar -tzf`, the same entries' names
 * @returns {boolean} True when it is safe to unpack
 */
export function safeReports(listing, names) {
  const kinds = listing.split('\n').filter(Boolean);
  const files = names.split('\n').filter(Boolean);
  return (
    kinds.length === files.length &&
    kinds.every((line) => line.startsWith('-') || line.startsWith('d')) &&
    files.every((file) => /^reports(\/|$)/.test(file) && !`/${file}/`.includes('/../'))
  );
}

/**
 * Unpack a file's reports into a folder, when they hold nothing but files under reports/
 * @param {Buffer} archive - The gzipped tar
 * @param {string} cwd - The folder
 * @returns {Promise<string>} What went wrong; empty when nothing did, or there was nothing
 */
export async function unpackReports(archive, cwd) {
  if (archive.length === 0) {
    return '';
  }
  if (archive.length > MOST_REPORT_BYTES) {
    return `the reports are over ${MOST_REPORT_BYTES} bytes, and were left out`;
  }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tihiro-checks-reports-'));
  try {
    const file = path.join(folder, 'reports.tar.gz');
    fs.writeFileSync(file, archive);
    const [listing, names] = await Promise.all([capture('tar', ['-tzvf', file]), capture('tar', ['-tzf', file])]);
    if (listing.code !== 0 || !safeReports(listing.stdout, names.stdout)) {
      return 'the reports hold something other than files under reports/, and were left out';
    }
    const unpacked = await capture('tar', ['-xzf', file, '-C', cwd]);
    return unpacked.code === 0 ? '' : `the reports did not unpack: ${unpacked.stderr.trim()}`;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * The files the log says have ended
 * @param {string} line - A line of the log
 * @returns {{done: number, total: number, exitCode: number, seconds: number, file: string}|null} The file that ended;
 *   null when the line says something else
 */
export function fileEndedIn(line) {
  const found = /^== file (\d+)\/(\d+) (\d+) (\d+)s (\S+)$/.exec(line);
  return found
    ? { done: Number(found[1]), total: Number(found[2]), exitCode: Number(found[3]), seconds: Number(found[4]), file: found[5] }
    : null;
}

/**
 * @typedef {Object} FileResult
 * @property {number} idx - Its place in the batch
 * @property {string} file - The file
 * @property {number} exitCode - Its tool's
 * @property {number} seconds - How long it ran
 * @property {string} log - Its output
 * @property {string} unpacked - What went wrong unpacking its reports; empty when nothing did
 */

/**
 * Run a batch on the service: send it, follow it, and unpack each file's reports into cwd as the file ends
 * @param {Object} options - The batch
 * @param {ChecksClient} options.client - The service
 * @param {string} options.cwd - The product's folder
 * @param {string} options.product - Its name
 * @param {string} options.stack - The stack whose image runs it
 * @param {number} options.fileTimeoutSeconds - The limit of one file
 * @param {string[]} options.files - The files to send, relative to cwd: the code, and each config
 * @param {{file: string, tool: string, config: string, output?: string}[]} options.entries - What to run
 * @param {(line: string) => void} [options.onLine] - Told each line of the log
 * @param {(result: FileResult) => void} [options.onFile] - Told as each file ends, its reports unpacked
 * @param {(id: string) => void} [options.onBatch] - Told the batch's id, once it has one
 * @param {boolean} [options.keep] - Leave the batch on the service at the end; it is forgotten otherwise
 * @returns {Promise<{id: string, state: string, results: FileResult[]}>} The batch and each file that ended
 */
export async function runBatch({ client, cwd, product, stack, fileTimeoutSeconds, files, entries, onLine = () => {}, onFile = () => {}, onBatch = () => {}, keep = false }) {
  const id = await client.create({ product, stack, fileTimeoutSeconds, files: entries });
  onBatch(id);
  await client.upload(id, packFiles(cwd, files));
  return followBatch({ client, cwd, id, onLine, onFile, keep });
}

/**
 * Follow a batch already sent - again, after the client restarted - to its end, unpacking each file's reports into
 * cwd as the file ends
 * @param {Object} options - The batch
 * @param {ChecksClient} options.client - The service
 * @param {string} options.cwd - The product's folder
 * @param {string} options.id - The batch
 * @param {(line: string) => void} [options.onLine] - Told each line of the log
 * @param {(result: FileResult) => void} [options.onFile] - Told as each file ends
 * @param {boolean} [options.keep] - Leave the batch on the service at the end
 * @param {number} [options.after] - The last line already seen
 * @returns {Promise<{id: string, state: string, results: FileResult[]}>} The batch and each file that ended
 */
export async function followBatch({ client, cwd, id, onLine = () => {}, onFile = () => {}, keep = false, after = 0 }) {
  const { files } = await client.batch(id);
  const places = new Map();
  files.forEach((/** @type {{idx: number, file: string}} */ one) => {
    places.set(one.file, [...(places.get(one.file) ?? []), one.idx]);
  });
  /** @type {FileResult[]} */
  const results = [];
  const seen = new Set();
  let last = after;
  let state = 'queued';
  while (state !== 'done' && state !== 'stopped') {
    const answer = await client.log(id, last);
    for (const { seq, line } of answer.lines) {
      last = seq;
      onLine(line);
      const ended = fileEndedIn(line);
      if (!ended) {
        continue;
      }
      const idx = (places.get(ended.file) ?? []).find((/** @type {number} */ one) => !seen.has(one));
      if (idx === undefined) {
        continue;
      }
      seen.add(idx);
      const [archive, log] = await Promise.all([client.reports(id, idx), client.fileLog(id, idx)]);
      const result = { idx, file: ended.file, exitCode: ended.exitCode, seconds: ended.seconds, log, unpacked: await unpackReports(archive, cwd) };
      results.push(result);
      onFile(result);
    }
    // The last lines of a batch that ended come with its state: one more call takes the rest.
    state = answer.lines.length === 0 ? answer.state : 'following';
  }
  if (!keep) {
    await client.forget(id);
  }
  return { id, state, results };
}
