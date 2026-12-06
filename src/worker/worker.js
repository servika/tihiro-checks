import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { commandOf, STACKS } from '../shared/tools.js';
import { dependencyContext, notRoot } from './images.js';
import { FILE_BYTES, filesToTake, machineReader, WARM_UP_MS } from './pace.js';

/**
 * A worker: takes files from the coordinator as the machine has room for them, and runs each in a container of its
 * own, from the image of its batch, without network, capabilities or root, with its own time limit. It gives back the
 * file's output, what it wrote under reports/ and its exit code.
 *
 * Its containers are the machine's, not its own: a worker that restarts - its image updated, say - finds the
 * containers it had started by their labels, waits for them and reports them as if it had never gone.
 */

/** What a file ends with when it could not run: its image did not build, or it could not start. */
const NOT_RUN = 70;

/** How long a batch's image is kept after its last file here, in case more of its files come. */
const KEEP_BATCH_IMAGE_MS = 10 * 60_000;

/** How long a dependency image is kept after its last use. */
const KEEP_DEPENDENCIES_MS = 7 * 24 * 3600_000;

/** How long a call to the coordinator is tried again before it is given up. */
const CALL_TRIES = Object.freeze({ waitMs: 10_000, tries: 360 });

/** The most of a file's output kept, bytes: the end of it. */
const MOST_LOG_BYTES = 16 * 1024 * 1024;

/**
 * @typedef {import('../coordinator/store.js').Claimed} Claimed
 */

/**
 * @typedef {Object} WorkerOptions
 * @property {string} url - The coordinator
 * @property {string} key - The worker's key
 * @property {string} name - The worker's name, as its key was given
 * @property {string} dataDir - Where sources and outputs wait
 * @property {string} imagesDir - This service's images/
 * @property {import('./docker.js').Docker} docker - The machine's Docker
 * @property {string[]} [stacks] - The stacks it runs
 * @property {() => {cores: number, busyCores: number|null, memoryFree: number}} [readMachine] - The machine now
 * @property {number} [tickMs] - How often it looks
 * @property {number} [warmUpMs] - How long a file just started counts as taking its core already
 * @property {number} [toolWorkers] - The workers each file's tool runs
 * @property {{memory: string, cpus: number, pids: number, tmp: string, shm: string}} [limits] - Each file's container
 * @property {(line: string) => void} [say] - Where it reports
 * @property {typeof fetch} [fetchFn] - HTTP
 * @property {(ms: number) => Promise<void>} [wait] - A pause
 */

/**
 * A pause
 * @param {number} ms - How long
 * @returns {Promise<void>} After it
 */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Keep the end of a file, no more than a limit
 * @param {string} file - The file
 * @param {number} limit - The most bytes
 * @returns {void}
 */
function keepEnd(file, limit) {
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  if (size <= limit) {
    return;
  }
  const kept = Buffer.alloc(limit);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, kept, 0, limit, size - limit);
  fs.closeSync(fd);
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`[the first ${size - limit} bytes were left out]\n`), kept]));
}

/**
 * Start a worker
 * @param {WorkerOptions} options - What it works with
 * @returns {{stop: () => Promise<void>, running: () => number, idle: () => Promise<void>}} It: stop it; how many files
 *   it runs; wait until it runs none
 */
export function startWorker({
  url,
  key,
  name,
  dataDir,
  imagesDir,
  docker,
  stacks = [...STACKS],
  readMachine = machineReader(),
  tickMs = 5000,
  warmUpMs = WARM_UP_MS,
  toolWorkers = 2,
  limits = { memory: '8g', cpus: toolWorkers + 1, pids: 4096, tmp: '4g', shm: '1g' },
  say = (line) => console.log(`[worker ${name}] ${line}`),
  fetchFn = fetch,
  wait = pause
}) {
  /** @type {Map<string, {batch: string, idx: number, stack: string, started: number, stopped?: boolean, inContainer?: boolean}>} */
  const running = new Map();
  /** @type {Map<string, Promise<{image: string}|{error: string}>>} */
  const batchImages = new Map();
  /** @type {Map<string, number>} */
  const batchLastUsed = new Map();
  /** @type {Map<string, number>} */
  const dependenciesUsed = new Map();
  /** @type {Set<Promise<void>>} */
  const working = new Set();
  let stopped = false;
  let ticking = false;
  let lastPrune = 0;

  /**
   * Call the coordinator, again while it does not answer
   * @param {string} method - The method
   * @param {string} route - The path
   * @param {{json?: unknown, file?: string, out?: string}} [body] - JSON to send, a file to send, or a file to fill
   * @returns {Promise<any>} The JSON it answered; null for none
   * @throws {Error} When it refuses, or does not answer for an hour
   */
  const call = async (method, route, { json, file, out } = {}) => {
    for (let tries = 0; ; tries += 1) {
      try {
        const response = await fetchFn(`${url}${route}`, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            ...(json === undefined ? {} : { 'content-type': 'application/json' }),
            ...(file ? { 'content-length': String(fs.statSync(file).size) } : {})
          },
          body: json !== undefined ? JSON.stringify(json) : file ? /** @type {any} */ (Readable.toWeb(fs.createReadStream(file))) : undefined,
          ...(file ? { duplex: 'half' } : {})
        });
        if (response.status >= 500) {
          throw new Error(`the coordinator answered ${response.status}`);
        }
        if (!response.ok) {
          const told = await response.text();
          const error = new Error(`${method} ${route}: ${response.status} ${told}`);
          /** @type {any} */ (error).refused = true;
          throw error;
        }
        if (out) {
          await pipeline(/** @type {any} */ (Readable.fromWeb(/** @type {any} */ (response.body))), fs.createWriteStream(out));
          return null;
        }
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      } catch (error) {
        if (/** @type {any} */ (error).refused || tries >= CALL_TRIES.tries || stopped) {
          throw error;
        }
        await wait(CALL_TRIES.waitMs);
      }
    }
  };

  /**
   * The image a batch runs in, built once here
   * @param {string} batch - The batch
   * @param {string} stack - Its stack
   * @returns {Promise<{image: string}|{error: string}>} Its tag; why there is none
   */
  const batchImage = (batch, stack) => {
    batchLastUsed.set(batch, Date.now());
    let built = batchImages.get(batch);
    if (!built) {
      built = buildBatchImage(batch, stack);
      batchImages.set(batch, built);
    }
    return built;
  };

  /**
   * Build a batch's image: its source fetched, its dependencies' image built when there is none
   * @param {string} batch - The batch
   * @param {string} stack - Its stack
   * @returns {Promise<{image: string}|{error: string}>} Its tag; why there is none
   */
  const buildBatchImage = async (batch, stack) => {
    const folder = path.join(dataDir, 'batches', batch);
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(path.join(folder, 'deps-context'), { recursive: true });
    const sourceTar = path.join(folder, 'source.tar');
    try {
      await call('GET', `/v1/work/batches/${batch}/source`, { out: sourceTar });
      const deps = await dependencyContext({ stack, sourceTar, imagesDir, context: path.join(folder, 'deps-context') });
      if (!(await docker.imageExists(deps.tag))) {
        say(`${batch}: building the ${stack} dependencies (${deps.files.length} files) as ${deps.tag}`);
        const logFile = path.join(folder, 'deps-build.log');
        if (!(await docker.build({ context: path.join(folder, 'deps-context'), dockerfile: deps.dockerfile, tag: deps.tag, logFile }))) {
          return { error: `the dependencies did not install:\n${tail(logFile)}` };
        }
      }
      dependenciesUsed.set(deps.tag, Date.now());
      const image = `tihiro-checks-batch:${batch}`;
      const logFile = path.join(folder, 'build.log');
      fs.copyFileSync(sourceTar, path.join(folder, 'code-context.tar'));
      const context = path.join(folder, 'code-context');
      fs.mkdirSync(context, { recursive: true });
      fs.renameSync(path.join(folder, 'code-context.tar'), path.join(context, 'source.tar'));
      fs.rmSync(sourceTar);
      const built = await docker.build({
        context,
        dockerfile: path.join(imagesDir, `${stack}.code.Dockerfile`),
        tag: image,
        buildArgs: { DEPS: deps.tag },
        logFile
      });
      fs.rmSync(context, { recursive: true, force: true });
      if (!built) {
        return { error: `the code did not build:\n${tail(logFile)}` };
      }
      if (!notRoot(await docker.imageUser(image))) {
        await docker.removeImage(image);
        return { error: `the ${stack} image runs as root, and is not run` };
      }
      say(`${batch}: image ${image} ready`);
      return { image };
    } catch (error) {
      return { error: /** @type {Error} */ (error).message };
    }
  };

  /**
   * The end of a log
   * @param {string} file - The log
   * @returns {string} Its last 60 lines
   */
  const tail = (file) =>
    fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(-60).join('\n') : '';

  /**
   * The container of a file
   * @param {string} batch - The batch
   * @param {number} idx - The file
   * @returns {string} Its name
   */
  const containerOf = (batch, idx) => `tck-${batch}-${idx}`;

  /**
   * Give a file's output, reports and exit code to the coordinator
   * @param {{batch: string, idx: number}} file - The file
   * @param {number} exitCode - How it ended
   * @param {number} seconds - How long it ran
   * @param {string} log - Its output
   * @param {string|null} reports - Its reports, gzipped; null when none
   * @returns {Promise<void>} When given
   */
  const report = async ({ batch, idx }, exitCode, seconds, log, reports) => {
    try {
      keepEnd(log, MOST_LOG_BYTES);
      await call('PUT', `/v1/work/files/${batch}/${idx}/log`, { file: log });
      if (reports) {
        await call('PUT', `/v1/work/files/${batch}/${idx}/reports`, { file: reports });
      }
      await call('POST', `/v1/work/files/${batch}/${idx}/end`, { json: { exitCode, seconds } });
    } catch (error) {
      // 409: the file was stopped, or went back to the queue meanwhile; what it did is not wanted.
      if (!(/** @type {any} */ (error).refused)) {
        say(`${batch}/${idx}: could not report: ${/** @type {Error} */ (error).message}`);
      }
    }
  };

  /**
   * Wait for a file's container, and report it
   * @param {{batch: string, idx: number, stack: string, started: number}} file - The file
   * @returns {Promise<void>} When reported
   */
  const finish = async (file) => {
    const container = containerOf(file.batch, file.idx);
    const exit = await docker.wait(container);
    const folder = path.join(dataDir, 'batches', file.batch, 'files', String(file.idx));
    fs.mkdirSync(folder, { recursive: true });
    const log = path.join(folder, 'log');
    const reports = path.join(folder, 'reports.tar.gz');
    await docker.logs(container, log);
    const hasReports = exit !== null && (await docker.copyReports(container, reports));
    await docker.remove(container);
    const seconds = Math.round((Date.now() - file.started) / 1000);
    await report(file, exit ?? NOT_RUN, seconds, log, hasReports ? reports : null);
    fs.rmSync(folder, { recursive: true, force: true });
  };

  /**
   * Run one file: its batch's image, its container, its report
   * @param {Claimed} claimed - The file
   * @returns {Promise<void>} When it has ended and been reported
   */
  const runFile = async (claimed) => {
    const id = `${claimed.batch}:${claimed.idx}`;
    /** @type {{batch: string, idx: number, stack: string, started: number, stopped?: boolean, inContainer?: boolean}} */
    const file = { batch: claimed.batch, idx: claimed.idx, stack: claimed.stack, started: Date.now() };
    running.set(id, file);
    try {
      const built = await batchImage(claimed.batch, claimed.stack);
      if ('error' in built) {
        const folder = path.join(dataDir, 'batches', claimed.batch, 'files', String(claimed.idx));
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'log'), `${built.error}\n`);
        await report(file, NOT_RUN, 0, path.join(folder, 'log'), null);
        return;
      }
      if (file.stopped) {
        return;
      }
      file.started = Date.now();
      const started = await docker.start({
        name: containerOf(claimed.batch, claimed.idx),
        image: built.image,
        labels: {
          'tihiro-checks.worker': name,
          'tihiro-checks.file': `${claimed.batch}.${claimed.idx}`,
          'tihiro-checks.stack': claimed.stack,
          'tihiro-checks.started': String(file.started)
        },
        env: {
          CI: '1',
          TIHIRO_TEST_WORKERS: String(toolWorkers),
          TIHIRO_TOOL_CONCURRENCY: String(toolWorkers)
        },
        command: [
          'timeout',
          '--kill-after=30',
          String(claimed.fileTimeoutSeconds),
          ...commandOf(claimed.entry, toolWorkers)
        ],
        limits
      });
      file.inContainer = started;
      if (!started) {
        await docker.remove(containerOf(claimed.batch, claimed.idx));
        const folder = path.join(dataDir, 'batches', claimed.batch, 'files', String(claimed.idx));
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'log'), 'the container did not start\n');
        await report(file, NOT_RUN, 0, path.join(folder, 'log'), null);
        return;
      }
      await finish(file);
    } finally {
      running.delete(id);
      batchLastUsed.set(claimed.batch, Date.now());
    }
  };

  /**
   * Keep a piece of work, so stop and idle can wait for it
   * @param {Promise<void>} work - It
   * @returns {void}
   */
  const track = (work) => {
    const kept = work.catch((error) => say(`failed: ${error.stack ?? error}`)).finally(() => working.delete(kept));
    working.add(kept);
  };

  /**
   * Take up the containers a worker of this name had started before it restarted
   * @returns {Promise<void>} When each is followed
   */
  const reattach = async () => {
    for (const container of await docker.containers(`tihiro-checks.worker=${name}`)) {
      const [batch, idx] = (container.labels['tihiro-checks.file'] ?? '').split('.');
      if (!/^[0-9a-f]{16}$/.test(batch) || !/^\d+$/.test(idx ?? '')) {
        continue;
      }
      const file = {
        batch,
        idx: Number(idx),
        stack: container.labels['tihiro-checks.stack'] ?? 'node',
        started: Number(container.labels['tihiro-checks.started']) || Date.now(),
        inContainer: true
      };
      const id = `${batch}:${idx}`;
      running.set(id, file);
      say(`${batch}/${idx}: taken up again after a restart`);
      track(finish(file).finally(() => running.delete(id)));
    }
  };

  /**
   * Remove the images no file needs now: batches' after a while, dependencies' after a week
   * @returns {Promise<void>} When removed
   */
  const tidy = async () => {
    const now = Date.now();
    for (const [batch, used] of batchLastUsed) {
      const busy = [...running.values()].some((file) => file.batch === batch);
      if (!busy && now - used > KEEP_BATCH_IMAGE_MS) {
        batchLastUsed.delete(batch);
        const built = await batchImages.get(batch);
        batchImages.delete(batch);
        if (built && 'image' in built) {
          await docker.removeImage(built.image);
        }
        fs.rmSync(path.join(dataDir, 'batches', batch), { recursive: true, force: true });
      }
    }
    if (now - lastPrune > 3600_000) {
      lastPrune = now;
      for (const { tag, created } of await docker.images('tihiro-checks.deps=1')) {
        const used = dependenciesUsed.get(tag) ?? Date.parse(created.replace(/ [A-Z]+$/, ''));
        if (Number.isFinite(used) && now - used > KEEP_DEPENDENCIES_MS) {
          await docker.removeImage(tag);
        }
      }
      await docker.pruneBuildCache();
    }
  };

  /**
   * Look at the machine and the coordinator once: tell what runs, stop what should stop, take what there is room for
   * @returns {Promise<void>} When done
   */
  const tick = async () => {
    if (ticking || stopped) {
      return;
    }
    ticking = true;
    try {
      const files = [...running.values()].map(({ batch, idx }) => ({ batch, idx }));
      const { stop } = await call('POST', '/v1/work/heartbeat', { json: { running: files } });
      for (const file of stop) {
        say(`${file.batch}/${file.idx}: stopped`);
        const held = running.get(`${file.batch}:${file.idx}`);
        if (held) {
          held.stopped = true;
        }
        await docker.remove(containerOf(file.batch, file.idx));
      }
      const machine = readMachine();
      const now = Date.now();
      const stackBytes = [...running.values()].map((file) => FILE_BYTES[/** @type {keyof FILE_BYTES} */ (file.stack)] ?? FILE_BYTES.dotnet);
      const count = filesToTake({
        ...machine,
        perFile: stackBytes.length > 0 ? Math.max(...stackBytes) : FILE_BYTES.dotnet,
        running: running.size,
        // A file still waiting for its batch's image takes no core yet, but will: it counts as warming up.
        warmingUp: [...running.values()].filter((file) => !file.inContainer || now - file.started < warmUpMs).length
      });
      if (count > 0) {
        const { files: claimed } = await call('POST', '/v1/work/claim', { json: { count, stacks } });
        for (const file of claimed) {
          track(runFile(file));
        }
        if (claimed.length > 0) {
          say(
            `took ${claimed.length}, running ${running.size}; ${machine.busyCores === null ? '?' : machine.busyCores.toFixed(1)} of ${machine.cores} cores busy, ${(machine.memoryFree / 1024 ** 3).toFixed(1)} GB free`
          );
        }
      }
      await tidy();
    } catch (error) {
      say(`could not reach the coordinator: ${/** @type {Error} */ (error).message}`);
    } finally {
      ticking = false;
    }
  };

  fs.mkdirSync(dataDir, { recursive: true });
  const timer = setInterval(() => track(tick()), tickMs);
  track(reattach().then(tick));

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
    },
    running: () => running.size,
    async idle() {
      while (working.size > 0) {
        await Promise.all([...working]);
      }
    }
  };
}

/**
 * The name a worker gives itself when none is set: the machine's
 * @returns {string} It
 */
export function machineName() {
  return os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 63) || 'worker';
}
