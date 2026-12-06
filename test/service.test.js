import { MOST_OPEN_BATCHES } from '../src/coordinator/store.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../src/coordinator/store.js';
import { startCoordinator } from '../src/coordinator/server.js';
import { startWorker } from '../src/worker/worker.js';
import { checksClient, ChecksError, followBatch, runBatch } from '../client/index.js';

const IMAGES = path.resolve(import.meta.dirname, '../images');

/** What the tests started, stopped at the end. */
const cleanup = [];
after(async () => {
  for (const one of cleanup.reverse()) {
    await one();
  }
});

/**
 * A folder of the test's own
 * @returns {string} Its path
 */
function folder() {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'tihiro-checks-service-'));
  cleanup.push(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}

/**
 * A product to send: a Node package and two source files, with a config for each
 * @returns {{cwd: string, files: string[], entries: {file: string, tool: string, config: string}[]}} It
 */
function product() {
  const cwd = folder();
  const files = {
    'package.json': JSON.stringify({ name: 'p', scripts: { postinstall: 'echo hi' } }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3 }),
    'src/a.js': 'export const a = 1;\n',
    'src/b.js': 'export const b = 2;\n',
    '.stryker-tmp/a.json': '{}',
    '.stryker-tmp/b.json': '{}'
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  }
  return {
    cwd,
    files: Object.keys(files),
    entries: [
      { file: 'src/a.js', tool: 'stryker-js', config: '.stryker-tmp/a.json' },
      { file: 'src/b.js', tool: 'stryker-js', config: '.stryker-tmp/b.json' }
    ]
  };
}

/**
 * A Docker that builds and runs nothing: each container "runs" by writing a report of its file, and ends when the test
 * lets it
 * @param {{hold?: boolean}} [options] - Keep each container running until release() is called
 * @returns {Object} The fake, with what it was asked
 */
function fakeDocker({ hold = false, buildMs = 0 } = {}) {
  const images = new Set();
  /** @type {Map<string, {spec: any, exit: Promise<number|null>, end: (code: number|null) => void}>} */
  const containers = new Map();
  const asked = { builds: /** @type {string[]} */ ([]), started: /** @type {any[]} */ ([]), removed: /** @type {string[]} */ ([]) };
  const fake = {
    asked,
    containers,
    /** Let every held container end with 0. */
    release() {
      containers.forEach((one) => one.end(0));
    },
    async build({ tag, context }) {
      asked.builds.push(tag);
      await new Promise((resolve) => setTimeout(resolve, buildMs));
      // The code's context holds the source; the dependencies' the dependency files alone.
      assert.ok(fs.existsSync(path.join(context, tag.startsWith('tihiro-checks-batch') ? 'source.tar' : 'deps/package.json')));
      images.add(tag);
      return true;
    },
    imageExists: async (tag) => images.has(tag),
    imageUser: async () => 'node',
    removeImage: async (tag) => {
      images.delete(tag);
    },
    images: async () => [],
    async start(spec) {
      asked.started.push(spec);
      let end = (/** @type {number|null} */ _code) => {};
      const exit = new Promise((resolve) => {
        end = resolve;
      });
      containers.set(spec.name, { spec, exit, end });
      if (!hold) {
        end(0);
      }
      return true;
    },
    wait: async (name) => (containers.has(name) ? containers.get(name)?.exit : null) ?? null,
    async logs(name, file) {
      fs.writeFileSync(file, `output of ${name}\n`);
    },
    async copyReports(name, file) {
      const container = containers.get(name);
      if (!container) {
        return false;
      }
      const root = folder();
      const config = container.spec.command.at(-3);
      fs.mkdirSync(path.join(root, 'reports', 'mutation'), { recursive: true });
      fs.writeFileSync(path.join(root, 'reports', 'mutation', `${path.basename(config)}`), JSON.stringify({ ran: config }));
      execFileSync('tar', ['-czf', file, '-C', root, 'reports'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      return true;
    },
    async remove(name) {
      asked.removed.push(name);
      containers.get(name)?.end(137);
      containers.delete(name);
    },
    containers: async () => [],
    pruneBuildCache: async () => {}
  };
  return /** @type {any} */ (fake);
}

/**
 * A coordinator, its client and a worker with a fake Docker
 * @param {{hold?: boolean, dbFile?: string}} [options] - Hold the containers; keep the state in a file
 * @returns {Promise<any>} Them
 */
async function service({ hold = false, dbFile = ':memory:', buildMs = 0, warmUpMs = 30_000 } = {}) {
  const store = openStore(dbFile);
  const coordinator = await startCoordinator({ store, dataDir: folder(), version: 'test', port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${coordinator.port}`;
  const docker = fakeDocker({ hold, buildMs });
  const worker = startWorker({
    url,
    key: store.renewKey('worker', 'w1'),
    name: 'w1',
    dataDir: folder(),
    imagesDir: IMAGES,
    docker,
    tickMs: 50,
    warmUpMs,
    readMachine: () => ({ cores: 4, busyCores: 0, memoryFree: 64 * 1024 ** 3 }),
    say: () => {},
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50)))
  });
  const client = checksClient({ url, key: store.addKey('client', 'factory'), wait: async () => {} });
  const stop = async () => {
    await worker.stop();
    await coordinator.close();
  };
  cleanup.push(stop);
  return { store, coordinator, url, docker, worker, client, stop };
}

describe('a batch through the service', () => {
  it("runs each file in its own container from the batch's image, and unpacks each file's reports as it ends", async () => {
    const { client, docker } = await service();
    const { cwd, files, entries } = product();
    const ended = [];
    const lines = [];
    const run = await runBatch({
      client,
      cwd,
      product: 'p',
      stack: 'node',
      fileTimeoutSeconds: 600,
      files,
      entries,
      onFile: (result) => ended.push(result),
      onLine: (line) => lines.push(line)
    });
    assert.equal(run.state, 'done');
    assert.deepEqual(ended.map((one) => [one.file, one.exitCode, one.unpacked]).sort(), [
      ['src/a.js', 0, ''],
      ['src/b.js', 0, '']
    ]);
    assert.match(ended[0].log, /^output of tck-/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'reports/mutation/a.json'), 'utf8')), { ran: '.stryker-tmp/a.json' });
    assert.ok(fs.existsSync(path.join(cwd, 'reports/mutation/b.json')));
    assert.equal(lines.at(-1), '== exit 0');
    // The dependencies built once, the batch's code once, and each file in a container of its own, closed off
    assert.equal(docker.asked.builds.filter((tag) => tag.startsWith('tihiro-checks-deps')).length, 1);
    assert.equal(docker.asked.builds.filter((tag) => tag.startsWith('tihiro-checks-batch')).length, 1);
    assert.equal(docker.asked.started.length, 2);
    const [spec] = docker.asked.started;
    assert.deepEqual(spec.command.slice(0, 3), ['timeout', '--kill-after=30', '600']);
    assert.deepEqual(spec.command.slice(3, 6), ['npx', 'stryker', 'run']);
    // And the batch is gone from the service once the client has it
    await assert.rejects(client.batch(run.id), (error) => error instanceof ChecksError && error.status === 404);
  });

  it('builds the dependencies of a second batch with the same lock file no more', async () => {
    const { client, docker } = await service();
    for (let round = 0; round < 2; round += 1) {
      const { cwd, files, entries } = product();
      fs.writeFileSync(path.join(cwd, 'src/a.js'), `export const a = ${round};\n`);
      await runBatch({ client, cwd, product: 'p', stack: 'node', fileTimeoutSeconds: 60, files, entries });
    }
    assert.equal(docker.asked.builds.filter((tag) => tag.startsWith('tihiro-checks-deps')).length, 1);
    assert.equal(docker.asked.builds.filter((tag) => tag.startsWith('tihiro-checks-batch')).length, 2);
  });

  it('stops a batch: its running containers are removed, and the client hears the end', async () => {
    const { client, docker } = await service({ hold: true });
    const { cwd, files, entries } = product();
    let id = '';
    const running = runBatch({
      client,
      cwd,
      product: 'p',
      stack: 'node',
      fileTimeoutSeconds: 60,
      files,
      entries,
      onBatch: (batch) => {
        id = batch;
      }
    });
    while (docker.asked.started.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.stop(id);
    const result = await running;
    assert.equal(result.state, 'stopped');
    assert.ok(result.results.every((one) => one.exitCode === 143));
    while (docker.asked.removed.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });

  it('goes on through a restart of the coordinator: the worker reports what ran meanwhile', async () => {
    const dbFile = path.join(folder(), 'coordinator.db');
    const first = await service({ hold: true, dbFile });
    const { cwd, files, entries } = product();
    let id = '';
    const running = runBatch({
      client: first.client,
      cwd,
      product: 'p',
      stack: 'node',
      fileTimeoutSeconds: 60,
      files,
      entries,
      keep: true,
      onBatch: (batch) => {
        id = batch;
      }
    }).catch((error) => error);
    while (first.docker.asked.started.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // When the coordinator goes, the files end, and it comes back on the same port and state
    const port = first.coordinator.port;
    await first.coordinator.close();
    first.docker.release();
    const store = openStore(dbFile);
    const again = await startCoordinator({ store, dataDir: folder(), version: 'test', port, host: '127.0.0.1' });
    cleanup.push(() => again.close());
    // Then the worker, trying again, reports both, and the client following again gets the end
    const client = checksClient({ url: `http://127.0.0.1:${port}`, key: store.addKey('client', 'later'), wait: async () => {} });
    await running;
    // The batch is the first client's: the new key does not see it
    await assert.rejects(client.batch(id), (error) => error instanceof ChecksError && error.status === 404);
    while (store.batch(id, null)?.state !== 'done') {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(store.files(id).map((file) => file.exitCode), [0, 0]);
  });

  it('refuses a request without a key, a worker route to a client, and a client the batch of another', async () => {
    const { url, client, store } = await service();
    assert.equal((await fetch(`${url}/v1/batches/0123456789abcdef`)).status, 401);
    assert.equal((await fetch(`${url}/v1/health`)).status, 200);
    const key = store.addKey('client', 'other');
    const claim = await fetch(`${url}/v1/work/claim`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: '{}' });
    assert.equal(claim.status, 403);
    const id = await client.create({ product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: product().entries });
    const other = checksClient({ url, key, wait: async () => {} });
    await assert.rejects(other.batch(id), (error) => error instanceof ChecksError && error.status === 404);
    await assert.rejects(
      client.create({ product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: [{ file: 'a', tool: 'sh', config: '.stryker-tmp/a' }] }),
      (error) => error instanceof ChecksError && error.status === 400
    );
    assert.equal((await client.health()).api, '1.0.0');
  });

  it('takes no more files while those it has wait for their image: they will take their cores', async () => {
    // Given a machine of 4 idle cores, an image that takes a while to build, and files that count as warm at once
    const { client, docker, store } = await service({ hold: true, buildMs: 600, warmUpMs: 1 });
    const { cwd, files } = product();
    const entries = Array.from({ length: 12 }, (_, i) => ({ file: `src/${i}.js`, tool: 'stryker-js', config: '.stryker-tmp/a.json' }));
    const id = await client.create({ product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: entries });
    const { packFiles } = await import('../client/index.js');
    await client.upload(id, packFiles(cwd, files));
    // When the image builds, Then the worker holds the 4 it took first, and takes no more meanwhile
    while (!docker.asked.builds.some((tag) => tag.startsWith('tihiro-checks-batch'))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(docker.asked.started.length, 0, 'the image is still building');
    assert.equal(store.files(id).filter((file) => file.state === 'running').length, 4);
    await client.stop(id);
  });

  it('refuses a new batch in maintenance, says so in health, and runs the batches it had to their end', async () => {
    // Given a batch under way, and then the service in maintenance
    const { client, store, docker } = await service({ hold: true });
    const { cwd, files, entries } = product();
    let id = '';
    const running = runBatch({ client, cwd, product: 'p', stack: 'node', fileTimeoutSeconds: 60, files, entries, onBatch: (batch) => { id = batch; } });
    while (docker.asked.started.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    store.setMaintenance(null, 'update');
    // Then health says it, a new batch is refused with the reason, and the one under way ends
    assert.deepEqual((await client.health()).maintenance?.reason, 'update');
    await assert.rejects(
      client.create({ product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: entries }),
      (error) => error instanceof ChecksError && error.status === 503 && /maintenance.*update/.test(error.message)
    );
    docker.release();
    assert.equal((await running).state, 'done');
    assert.ok(id);
  });

  it('refuses a batch past the most a client may hold open, and serves the outlook', async () => {
    // Given a client holding as many open batches as it may
    const { client, store } = await service({ hold: true });
    const { entries } = product();
    const ids = [];
    for (let i = 0; i < MOST_OPEN_BATCHES; i += 1) {
      ids.push(await client.create({ product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: entries }));
    }
    // Then one more is refused with 429, and a batch carries its outlook
    await assert.rejects(
      client.create({ product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: entries }),
      (error) => error instanceof ChecksError && error.status === 429
    );
    const batch = await client.batch(ids[0]);
    assert.equal(batch.outlook?.filesLeft, entries.length);
    for (const id of ids) {
      store.stopBatch(id);
    }
  });

  it('follows a batch again from where a client left it', async () => {
    const { client } = await service();
    const { cwd, files, entries } = product();
    const first = await runBatch({ client, cwd, product: 'p', stack: 'node', fileTimeoutSeconds: 60, files, entries, keep: true });
    const again = await followBatch({ client, cwd: folder(), id: first.id });
    assert.equal(again.results.length, 2);
  });
});
