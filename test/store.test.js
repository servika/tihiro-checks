import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { KEEP_ENDED_MS, LOST_AFTER_MS, MOST_ATTEMPTS, NOT_RUN, openStore, STOPPED } from '../src/coordinator/store.js';
import { MOST_OPEN_BATCHES } from '../src/coordinator/store.js';
import { readBatchRequest } from '../src/shared/tools.js';
import { queueLine } from '../src/coordinator/server.js';

/**
 * A store on a clock the test moves
 * @returns {{store: ReturnType<typeof openStore>, clock: {now: number}}} Them
 */
function storeWithClock() {
  const clock = { now: 1_000_000 };
  return { store: openStore(':memory:', { now: () => clock.now }), clock };
}

/**
 * A batch request of so many files
 * @param {string} product - Its product
 * @param {number} count - How many files
 * @returns {ReturnType<typeof readBatchRequest>} It
 */
function request(product, count) {
  return readBatchRequest({
    product,
    stack: 'node',
    fileTimeoutSeconds: 60,
    files: Array.from({ length: count }, (_, i) => ({ file: `src/${i}.js`, tool: 'stryker-js', config: `.stryker-tmp/${i}.json` }))
  });
}

describe('the queue', () => {
  it('gives no file of a batch whose source has not come, then gives the batches by turns', () => {
    const { store, clock } = storeWithClock();
    store.addKey('client', 'a');
    store.addKey('client', 'b');
    const first = store.createBatch('a', request('one', 3));
    clock.now += 1;
    const second = store.createBatch('b', request('two', 3));
    assert.deepEqual(store.claim('w', 5, ['node']), []);
    store.sourceArrived(first);
    store.sourceArrived(second);
    // Then the two batches share the worker, rather than the first taking it all
    const claimed = store.claim('w', 4, ['node']).map((file) => `${file.batch === first ? 'one' : 'two'}:${file.idx}`);
    assert.deepEqual(claimed, ['one:0', 'two:0', 'one:1', 'two:1']);
    // And a worker of another stack is given none
    assert.deepEqual(store.claim('w2', 4, ['python']), []);
  });

  it('shares the machines by client, not by batch: many batches do not buy more of them', () => {
    // Given client a with three batches and client b with one
    const { store, clock } = storeWithClock();
    store.addKey('client', 'a');
    store.addKey('client', 'b');
    for (const name of ['a1', 'a2', 'a3']) {
      store.sourceArrived(store.createBatch('a', request(name, 4)));
      clock.now += 1;
    }
    const b = store.createBatch('b', request('b1', 4));
    store.sourceArrived(b);
    // When a worker takes six, Then each client gets three
    const claimed = store.claim('w', 6, ['node']);
    assert.equal(claimed.filter((file) => file.batch === b).length, 3);
    // And a's three are spread over its batches
    assert.equal(new Set(claimed.filter((file) => file.batch !== b).map((file) => file.batch)).size, 3);
  });

  it('counts the batches a client holds not yet ended', () => {
    const { store } = storeWithClock();
    store.addKey('client', 'a');
    const one = store.createBatch('a', request('one', 1));
    store.createBatch('a', request('two', 1));
    assert.equal(store.openBatches('a'), 2);
    store.stopBatch(one);
    assert.equal(store.openBatches('a'), 1);
    assert.ok(MOST_OPEN_BATCHES >= 10);
  });

  it("estimates a batch's time from the files that ended, its client's files before it, and the clients sharing", () => {
    // Given client a's files that took 100 s each, and two clients now waiting
    const { store, clock } = storeWithClock();
    store.addKey('client', 'a');
    store.addKey('client', 'b');
    const done = store.createBatch('a', request('done', 2));
    store.sourceArrived(done);
    for (const file of store.claim('w', 2, ['node'])) {
      store.fileEnded('w', done, file.idx, 0, 100);
    }
    assert.equal(store.outlook(done)?.estimateSeconds, 0, 'nothing left');
    clock.now += 1;
    const first = store.createBatch('a', request('first', 4));
    store.sourceArrived(first);
    clock.now += 1;
    const second = store.createBatch('a', request('second', 4));
    store.sourceArrived(second);
    store.sourceArrived(store.createBatch('b', request('other', 4)));
    store.claim('w', 4, ['node']);
    // Then the second waits for the first: 8 files, 2 of the 4 slots its client's, 100 s a file
    assert.deepEqual(store.outlook(second), {
      filesLeft: 8,
      clientsSharing: 2,
      slots: 4,
      averageFileSeconds: 100,
      estimateSeconds: 400
    });
    assert.equal(store.outlook('nope'), null);
  });

  it("holds a client to the files it may run at once", () => {
    const { store } = storeWithClock();
    store.addKey('client', 'small', 2);
    const id = store.createBatch('small', request('one', 5));
    store.sourceArrived(id);
    assert.equal(store.claim('w', 5, ['node']).length, 2);
    assert.equal(store.claim('w', 5, ['node']).length, 0);
  });

  it('ends the batch with its last file, and writes the lines a client follows', () => {
    const { store } = storeWithClock();
    store.addKey('client', 'a');
    const id = store.createBatch('a', request('one', 2));
    store.sourceArrived(id);
    const [one, two] = store.claim('w', 2, ['node']);
    assert.equal(store.fileEnded('other', id, one.idx, 0, 5), false, 'not the worker that holds it');
    assert.equal(store.fileEnded('w', id, one.idx, 0, 5), true);
    assert.equal(store.fileEnded('w', id, two.idx, 1, 7), true);
    assert.deepEqual(
      store.logAfter(id, 0).map((row) => row.line),
      ['== queued', '== file 1/2 0 5s src/0.js', '== file 2/2 1 7s src/1.js', '== exit 0']
    );
    assert.equal(store.batch(id, 'a')?.state, 'done');
    assert.equal(store.batch(id, 'b'), null, "another client's");
  });

  it('stops a batch: what waits ends at once, what runs is stopped on its worker', () => {
    const { store } = storeWithClock();
    store.addKey('client', 'a');
    const id = store.createBatch('a', request('one', 3));
    store.sourceArrived(id);
    const [running] = store.claim('w', 1, ['node']);
    store.stopBatch(id);
    assert.deepEqual(store.heartbeat('w', [{ batch: id, idx: running.idx }]), [{ batch: id, idx: running.idx }]);
    assert.equal(store.fileEnded('w', id, running.idx, 0, 9), false);
    assert.equal(store.batch(id, 'a')?.state, 'stopped');
    assert.ok(store.files(id).every((file) => file.exitCode === STOPPED));
    assert.equal(store.logAfter(id, 0).at(-1)?.line, `== exit ${STOPPED}`);
  });

  it('puts back a file whose worker went silent, and ends it as lost after the last try', () => {
    const { store, clock } = storeWithClock();
    store.addKey('client', 'a');
    const id = store.createBatch('a', request('one', 1));
    store.sourceArrived(id);
    for (let attempt = 1; attempt <= MOST_ATTEMPTS; attempt += 1) {
      assert.equal(store.claim(`w${attempt}`, 1, ['node']).length, 1);
      clock.now += LOST_AFTER_MS + 1;
      store.reap();
    }
    assert.equal(store.files(id)[0].exitCode, NOT_RUN);
    assert.equal(store.batch(id, 'a')?.state, 'done');
    // A heartbeat keeps a file its worker's
    const kept = store.createBatch('a', request('two', 1));
    store.sourceArrived(kept);
    const [file] = store.claim('w', 1, ['node']);
    clock.now += LOST_AFTER_MS - 1000;
    store.heartbeat('w', [{ batch: kept, idx: file.idx }]);
    clock.now += 2000;
    assert.equal(store.reap().requeued, 0);
  });

  it('lets an ended batch go after a day', () => {
    const { store, clock } = storeWithClock();
    store.addKey('client', 'a');
    const id = store.createBatch('a', request('one', 1));
    store.sourceArrived(id);
    store.stopBatch(id);
    assert.deepEqual(store.reap().expired, []);
    clock.now += KEEP_ENDED_MS + 1;
    assert.deepEqual(store.reap().expired, [id]);
  });

  it('keeps only a digest of a key, and knows who holds it', () => {
    const { store } = storeWithClock();
    const key = store.addKey('client', 'a', 3);
    assert.match(key, /^tck_/);
    assert.deepEqual(store.whoIs(key), { role: 'client', name: 'a', maxFiles: 3 });
    assert.equal(store.whoIs(`${key}x`), null);
    const renewed = store.renewKey('worker', 'local');
    assert.match(renewed, /^tcw_/);
    assert.notEqual(store.renewKey('worker', 'local'), renewed);
    assert.equal(store.whoIs(renewed), null, 'the old key no longer works');
  });
});

describe('maintenance', () => {
  it('stops a worker in maintenance taking files, and lets it take them again after', () => {
    // Given a queued batch and a worker in maintenance
    const { store } = storeWithClock();
    store.addKey('client', 'a');
    const id = store.createBatch('a', request('one', 2));
    store.sourceArrived(id);
    store.setMaintenance('w1', 'new disk');
    // Then it takes none, another worker takes them, and out of maintenance it takes again
    assert.deepEqual(store.claim('w1', 2, ['node']), []);
    assert.equal(store.claim('w2', 1, ['node']).length, 1);
    store.setMaintenance('w1', null);
    assert.equal(store.claim('w1', 1, ['node']).length, 1);
    assert.deepEqual(store.workersInMaintenance(), []);
  });

  it("says the service's maintenance in the log, and when it has drained", () => {
    // Given the service in maintenance with a file running
    const { store, clock } = storeWithClock();
    store.addKey('client', 'a');
    const id = store.createBatch('a', request('one', 1));
    store.sourceArrived(id);
    const [file] = store.claim('w', 1, ['node']);
    store.setMaintenance(null, 'update to 0.2');
    assert.match(queueLine(store, clock.now), /MAINTENANCE \(update to 0\.2\): no new batches; draining/);
    // When the file ends, Then it is drained
    store.fileEnded('w', id, file.idx, 0, 1);
    assert.match(queueLine(store, clock.now), /drained, safe to restart/);
  });
});

describe('the queue in the log', () => {
  it('says what waits and runs in all, in each batch and on each worker', () => {
    // Given two batches, one with a file running on a worker, and one still without its source
    const { store, clock } = storeWithClock();
    store.addKey('client', 'factory');
    const id = store.createBatch('factory', request('coworking', 3));
    store.sourceArrived(id);
    store.createBatch('factory', request('haku', 2));
    const [file] = store.claim('w1', 1, ['node']);
    store.heartbeat('w1', [{ batch: id, idx: file.idx }]);
    clock.now += 4000;
    // Then the line says it, oldest batch first
    assert.equal(
      queueLine(store, clock.now),
      '[queue] 4 waiting, 1 running in 2 batch(es) | batches: coworking (factory) 0/3 ended, 1 running, 2 waiting; ' +
        'haku (factory) 0/2 ended, 0 running, 2 waiting, source not yet in | workers: w1 1 running, seen 4s ago'
    );
    // And an empty queue says so in short
    assert.equal(queueLine(openStore(':memory:')), '[queue] 0 waiting, 0 running in 0 batch(es)');
  });
});

describe('a batch request', () => {
  it('refuses what a batch may not ask for', () => {
    const good = { product: 'p', stack: 'node', fileTimeoutSeconds: 60, files: [{ file: 'a.js', tool: 'stryker-js', config: '.stryker-tmp/a.json' }] };
    assert.equal(readBatchRequest(good).files.length, 1);
    const refused = [
      { ...good, product: 'P q' },
      { ...good, stack: 'ruby' },
      { ...good, fileTimeoutSeconds: 0 },
      { ...good, files: [] },
      { ...good, files: [{ ...good.files[0], tool: 'mutmut' }] },
      { ...good, files: [{ ...good.files[0], tool: 'sh' }] },
      { ...good, files: [{ ...good.files[0], config: '../etc/passwd' }] },
      { ...good, files: [{ ...good.files[0], config: '.stryker-tmp/../../x' }] },
      { ...good, files: [{ ...good.files[0], output: '.stryker-tmp/out' }] },
      { ...good, files: [{ ...good.files[0], file: 'a b.js' }] }
    ];
    for (const body of refused) {
      assert.throws(() => readBatchRequest(body), Error, JSON.stringify(body));
    }
  });
});
