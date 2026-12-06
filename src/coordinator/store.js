import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { digestOf, newKey } from './keys.js';

/**
 * The coordinator's state, in SQLite on its volume: the keys, the batches, each file of a batch and where it is, and
 * the log a client follows. It lives through a restart of the coordinator: a worker goes on with the files it holds and
 * reports them when the coordinator is back.
 *
 * A file is queued, then running on one worker, then ended with the exit code of its tool. Workers are given files one
 * at a time across batches: the batch with the fewest files running goes first, so two products share the machines
 * rather than the first taking them all.
 */

/** How long a running file may go without its worker's word before it goes back to the queue. */
export const LOST_AFTER_MS = 3 * 60_000;

/** How many times a file is given to a worker before it is ended as lost. */
export const MOST_ATTEMPTS = 3;

/** How long an ended batch's reports are kept when its client does not forget it. */
export const KEEP_ENDED_MS = 24 * 3600_000;

/** How long a batch may wait for its source. */
export const KEEP_UPLOADING_MS = 3600_000;

/** What a file that could not run, or was lost, ends with. */
export const NOT_RUN = 70;

/** The most batches a client may hold not yet ended: more waits on the client's side, not in the queue. */
export const MOST_OPEN_BATCHES = 20;

/** What each file of a stopped batch that had not ended ends with. */
export const STOPPED = 143;

const SCHEMA = `
create table if not exists keys (
  digest text primary key, role text not null, name text not null unique, max_files integer not null, created integer not null);
create table if not exists batches (
  id text primary key, client text not null, product text not null, stack text not null, file_timeout integer not null,
  total integer not null, done integer not null default 0, state text not null, created integer not null, ended integer);
create table if not exists files (
  batch text not null, idx integer not null, file text not null, tool text not null, config text not null, output text,
  state text not null, worker text, seen integer, started integer, ended integer, exit_code integer, seconds integer,
  attempts integer not null default 0, primary key (batch, idx));
create index if not exists files_state on files (state);
create table if not exists log (batch text not null, seq integer not null, line text not null, primary key (batch, seq));
create table if not exists workers (name text primary key, seen integer not null, running integer not null);
create table if not exists maintenance (scope text primary key, reason text not null, since integer not null);
`;

/**
 * @typedef {Object} Claimed
 * @property {string} batch - The batch's id
 * @property {number} idx - The file's place in it
 * @property {import('../shared/tools.js').FileEntry} entry - The file
 * @property {string} stack - The batch's stack
 * @property {number} fileTimeoutSeconds - Its limit
 */

/**
 * Open the coordinator's state
 * @param {string} file - The database file; ':memory:' for a test
 * @param {{now?: () => number}} [options] - The clock
 * @returns {ReturnType<typeof storeOver>} The store
 */
export function openStore(file, { now = Date.now } = {}) {
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
  db.exec(SCHEMA);
  return storeOver(db, now);
}

/**
 * The store's operations over an open database
 * @param {DatabaseSync} db - The database
 * @param {() => number} now - The clock
 * @returns {Object} The operations
 */
function storeOver(db, now) {
  /**
   * Run statements as one
   * @template T
   * @param {() => T} work - What to run
   * @returns {T} What it gave
   */
  const atomically = (work) => {
    db.exec('begin immediate');
    try {
      const result = work();
      db.exec('commit');
      return result;
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  };

  /**
   * Add a line to a batch's log
   * @param {string} batch - The batch
   * @param {string} line - The line
   * @returns {void}
   */
  const say = (batch, line) => {
    const last = /** @type {{seq: number|null}} */ (db.prepare('select max(seq) as seq from log where batch = ?').get(batch));
    db.prepare('insert into log (batch, seq, line) values (?, ?, ?)').run(batch, (last.seq ?? 0) + 1, line);
  };

  /**
   * End one file and, with it the last, its batch
   * @param {string} batch - The batch
   * @param {number} idx - The file
   * @param {number} exitCode - How it ended
   * @param {number} seconds - How long it ran
   * @returns {void}
   */
  const endFile = (batch, idx, exitCode, seconds) => {
    db.prepare(
      "update files set state = 'ended', ended = ?, exit_code = ?, seconds = ?, worker = null where batch = ? and idx = ?"
    ).run(now(), exitCode, seconds, batch, idx);
    db.prepare('update batches set done = done + 1 where id = ?').run(batch);
    const row = /** @type {{done: number, total: number, state: string}} */ (
      db.prepare('select done, total, state from batches where id = ?').get(batch)
    );
    const file = /** @type {{file: string}} */ (db.prepare('select file from files where batch = ? and idx = ?').get(batch, idx));
    say(batch, `== file ${row.done}/${row.total} ${exitCode} ${seconds}s ${file.file}`);
    if (row.done === row.total) {
      const stopped = row.state === 'stopping';
      db.prepare('update batches set state = ?, ended = ? where id = ?').run(stopped ? 'stopped' : 'done', now(), batch);
      say(batch, `== exit ${stopped ? STOPPED : 0}`);
    }
  };

  return {
    /**
     * Add a key
     * @param {'client'|'worker'} role - Who holds it
     * @param {string} name - Its holder's name, unique
     * @param {number} [maxFiles] - For a client, the most of its files running at once
     * @returns {string} The key, shown once
     */
    addKey(role, name, maxFiles = 1000) {
      const key = newKey(role);
      db.prepare('insert into keys (digest, role, name, max_files, created) values (?, ?, ?, ?, ?)').run(
        digestOf(key),
        role,
        name,
        maxFiles,
        now()
      );
      return key;
    },

    /**
     * Replace a holder's key, or add one
     * @param {'client'|'worker'} role - Who holds it
     * @param {string} name - Its holder
     * @returns {string} The new key
     */
    renewKey(role, name) {
      db.prepare('delete from keys where name = ?').run(name);
      return this.addKey(role, name);
    },

    /**
     * Remove a key
     * @param {string} name - Its holder
     * @returns {boolean} True when there was one
     */
    removeKey(name) {
      return Number(db.prepare('delete from keys where name = ?').run(name).changes) > 0;
    },

    /**
     * The keys there are, without the keys
     * @returns {{role: string, name: string, maxFiles: number, created: number}[]} Them
     */
    keys() {
      return /** @type {any[]} */ (
        db.prepare('select role, name, max_files as maxFiles, created from keys order by created').all()
      );
    },

    /**
     * Who holds a key
     * @param {string} key - The key
     * @returns {{role: 'client'|'worker', name: string, maxFiles: number}|null} Its holder; null when it is none of ours
     */
    whoIs(key) {
      const row = db.prepare('select role, name, max_files as maxFiles from keys where digest = ?').get(digestOf(key));
      return row ? /** @type {any} */ ({ ...row }) : null;
    },

    /**
     * Take a batch, to wait for its source
     * @param {string} client - Its client
     * @param {import('../shared/tools.js').BatchRequest} request - What it holds
     * @returns {string} Its id
     */
    createBatch(client, request) {
      const id = randomBytes(8).toString('hex');
      atomically(() => {
        db.prepare(
          "insert into batches (id, client, product, stack, file_timeout, total, state, created) values (?, ?, ?, ?, ?, ?, 'uploading', ?)"
        ).run(id, client, request.product, request.stack, request.fileTimeoutSeconds, request.files.length, now());
        const insert = db.prepare(
          "insert into files (batch, idx, file, tool, config, output, state) values (?, ?, ?, ?, ?, ?, 'queued')"
        );
        request.files.forEach((entry, idx) =>
          insert.run(id, idx, entry.file, entry.tool, entry.config, entry.output ?? null)
        );
      });
      return id;
    },

    /**
     * Queue a batch whose source has come
     * @param {string} id - The batch
     * @returns {void}
     */
    sourceArrived(id) {
      atomically(() => {
        db.prepare("update batches set state = 'queued' where id = ? and state = 'uploading'").run(id);
        say(id, '== queued');
      });
    },

    /**
     * A batch, when the client may see it
     * @param {string} id - The batch
     * @param {string|null} client - The client asking; null for a worker or the coordinator
     * @returns {{id: string, client: string, product: string, stack: string, state: string, total: number,
     *   done: number, created: number, ended: number|null, fileTimeoutSeconds: number}|null} It; null when there is no
     *   such batch of the client's
     */
    batch(id, client) {
      const row = /** @type {any} */ (
        db
          .prepare(
            'select id, client, product, stack, state, total, done, created, ended, file_timeout as fileTimeoutSeconds from batches where id = ?'
          )
          .get(id)
      );
      return row && (client === null || row.client === client) ? { ...row } : null;
    },

    /**
     * The files of a batch and where each is
     * @param {string} id - The batch
     * @returns {{idx: number, file: string, state: string, exitCode: number|null, seconds: number|null,
     *   worker: string|null}[]} Them, in order
     */
    files(id) {
      return /** @type {any[]} */ (
        db
          .prepare(
            'select idx, file, state, exit_code as exitCode, seconds, worker from files where batch = ? order by idx'
          )
          .all(id)
      ).map((row) => ({ ...row }));
    },

    /**
     * The lines of a batch's log after one
     * @param {string} id - The batch
     * @param {number} after - The last line seen; 0 for all
     * @returns {{seq: number, line: string}[]} The lines after it
     */
    logAfter(id, after) {
      return /** @type {any[]} */ (
        db.prepare('select seq, line from log where batch = ? and seq > ? order by seq limit 5000').all(id, after)
      ).map((row) => ({ ...row }));
    },

    /**
     * Give a worker up to so many files, the batch with the fewest running first
     * @param {string} worker - The worker
     * @param {number} count - How many it has room for
     * @param {string[]} stacks - The stacks it runs
     * @returns {Claimed[]} The files, now running on it
     */
    claim(worker, count, stacks) {
      if (count < 1 || stacks.length === 0 || this.maintenance(worker)) {
        return [];
      }
      const places = stacks.map(() => '?').join(', ');
      const next = db.prepare(`
        select f.batch, f.idx, f.file, f.tool, f.config, f.output, b.stack, b.file_timeout as fileTimeoutSeconds
        from files f join batches b on b.id = f.batch join keys k on k.name = b.client
        where f.state = 'queued' and b.state = 'queued' and b.stack in (${places})
          and (select count(*) from files r join batches rb on rb.id = r.batch
               where r.state = 'running' and rb.client = b.client) < k.max_files
        order by
          (select count(*) from files r join batches rb on rb.id = r.batch where r.state = 'running' and rb.client = b.client),
          (select count(*) from files r where r.batch = f.batch and r.state = 'running'), b.created, f.idx
        limit 1`);
      const take = db.prepare(
        "update files set state = 'running', worker = ?, seen = ?, started = ?, attempts = attempts + 1 where batch = ? and idx = ?"
      );
      return atomically(() => {
        /** @type {Claimed[]} */
        const claimed = [];
        for (let one = 0; one < count; one += 1) {
          const row = /** @type {any} */ (next.get(...stacks));
          if (!row) {
            break;
          }
          take.run(worker, now(), now(), row.batch, row.idx);
          claimed.push({
            batch: row.batch,
            idx: row.idx,
            entry: { file: row.file, tool: row.tool, config: row.config, ...(row.output ? { output: row.output } : {}) },
            stack: row.stack,
            fileTimeoutSeconds: row.fileTimeoutSeconds
          });
        }
        return claimed;
      });
    },

    /**
     * A worker's word: what it runs. Answered with the files of those it should stop
     * @param {string} worker - The worker
     * @param {{batch: string, idx: number}[]} running - What it runs
     * @returns {{batch: string, idx: number}[]} The files to stop: their batch was stopped, or they are not its
     */
    heartbeat(worker, running) {
      return atomically(() => {
        db.prepare('insert into workers (name, seen, running) values (?, ?, ?) on conflict (name) do update set seen = excluded.seen, running = excluded.running').run(
          worker,
          now(),
          running.length
        );
        const touch = db.prepare("update files set seen = ? where batch = ? and idx = ? and state = 'running' and worker = ?");
        /** @type {{batch: string, idx: number}[]} */
        const stop = [];
        for (const file of running) {
          if (Number(touch.run(now(), file.batch, file.idx, worker).changes) === 0) {
            stop.push(file);
          }
        }
        return stop;
      });
    },

    /**
     * A worker says a file ended
     * @param {string} worker - The worker
     * @param {string} batch - The batch
     * @param {number} idx - The file
     * @param {number} exitCode - Its tool's exit code
     * @param {number} seconds - How long it ran
     * @returns {boolean} True when it was the worker's to end; false when it went back to the queue meanwhile
     */
    fileEnded(worker, batch, idx, exitCode, seconds) {
      return atomically(() => {
        const row = db.prepare("select 1 from files where batch = ? and idx = ? and state = 'running' and worker = ?").get(
          batch,
          idx,
          worker
        );
        if (!row) {
          return false;
        }
        endFile(batch, idx, exitCode, seconds);
        return true;
      });
    },

    /**
     * Stop a batch: what waits ends at once, what runs ends when its worker hears
     * @param {string} id - The batch
     * @returns {void}
     */
    stopBatch(id) {
      atomically(() => {
        const row = /** @type {{state: string}|undefined} */ (db.prepare('select state from batches where id = ?').get(id));
        if (!row || row.state === 'done' || row.state === 'stopped') {
          return;
        }
        db.prepare("update batches set state = 'stopping' where id = ?").run(id);
        say(id, '== stopping');
        // The running files go back to the queue's word: the heartbeat no longer finds them its worker's, and the
        // worker stops them.
        const open = /** @type {{idx: number}[]} */ (
          db.prepare("select idx from files where batch = ? and state in ('queued', 'running') order by idx").all(id)
        );
        db.prepare("update files set state = 'queued' where batch = ? and state = 'running'").run(id);
        open.forEach((file) => endFile(id, file.idx, STOPPED, 0));
        if (open.length === 0) {
          db.prepare("update batches set state = 'stopped', ended = ? where id = ?").run(now(), id);
          say(id, `== exit ${STOPPED}`);
        }
      });
    },

    /**
     * Remove a batch and all it holds
     * @param {string} id - The batch
     * @returns {void}
     */
    forgetBatch(id) {
      atomically(() => {
        for (const table of ['files', 'log']) {
          db.prepare(`delete from ${table} where batch = ?`).run(id);
        }
        db.prepare('delete from batches where id = ?').run(id);
      });
    },

    /**
     * Put back what lost its worker, and say which batches are old enough to go
     * @returns {{requeued: number, expired: string[]}} How many files went back; the batches to remove
     */
    reap() {
      return atomically(() => {
        const lost = /** @type {{batch: string, idx: number, attempts: number}[]} */ (
          db.prepare("select batch, idx, attempts from files where state = 'running' and seen < ?").all(now() - LOST_AFTER_MS)
        );
        let requeued = 0;
        for (const file of lost) {
          if (file.attempts >= MOST_ATTEMPTS) {
            endFile(file.batch, file.idx, NOT_RUN, 0);
          } else {
            db.prepare("update files set state = 'queued', worker = null where batch = ? and idx = ?").run(file.batch, file.idx);
            say(file.batch, `== requeued ${file.idx}: its worker went silent`);
            requeued += 1;
          }
        }
        const expired = /** @type {{id: string}[]} */ (
          db
            .prepare(
              "select id from batches where (ended is not null and ended < ?) or (state = 'uploading' and created < ?)"
            )
            .all(now() - KEEP_ENDED_MS, now() - KEEP_UPLOADING_MS)
        ).map((row) => row.id);
        return { requeued, expired };
      });
    },

    /**
     * The workers that spoke lately, and the queue's size
     * @returns {{workers: {name: string, seen: number, running: number}[], queued: number, running: number}} Them
     */
    status() {
      const count = (/** @type {string} */ state) =>
        Number(/** @type {{n: number}} */ (db.prepare('select count(*) as n from files where state = ?').get(state)).n);
      return {
        workers: /** @type {any[]} */ (db.prepare('select name, seen, running from workers order by name').all()).map(
          (row) => ({ ...row })
        ),
        queued: count('queued'),
        running: count('running')
      };
    },

    /**
     * How many batches a client holds not yet ended
     * @param {string} client - The client
     * @returns {number} How many
     */
    openBatches(client) {
      return Number(
        /** @type {{n: number}} */ (
          db
            .prepare("select count(*) as n from batches where client = ? and state in ('uploading', 'queued', 'stopping')")
            .get(client)
        ).n
      );
    },

    /**
     * What a batch may expect: the files of its client before and in it, the clients the machines are shared by, and
     * from the files that ended in the last day, how long it may take. An estimate, and null while nothing has ended.
     * @param {string} id - The batch
     * @returns {{filesLeft: number, clientsSharing: number, slots: number, averageFileSeconds: number|null,
     *   estimateSeconds: number|null}|null} It; null for no such batch
     */
    outlook(id) {
      const batch = /** @type {any} */ (db.prepare('select client, stack, created from batches where id = ?').get(id));
      if (!batch) {
        return null;
      }
      const one = (/** @type {string} */ sql, /** @type {any[]} */ ...args) =>
        /** @type {any} */ (db.prepare(sql).get(...args));
      const { left } = one(
        `select count(*) as left from files f join batches b on b.id = f.batch
         where b.client = ? and b.state in ('uploading', 'queued') and f.state in ('queued', 'running')
           and (b.created < ? or b.id = ?)`,
        batch.client,
        batch.created,
        id
      );
      const { clients } = one(
        `select count(distinct b.client) as clients from files f join batches b on b.id = f.batch
         where b.state in ('uploading', 'queued') and f.state in ('queued', 'running')`
      );
      // The machines' room: as many files as run now, or at least one.
      const slots = Math.max(1, Number(one("select count(*) as n from files where state = 'running'").n));
      const { average } = one(
        `select avg(seconds) as average from (
           select f.seconds from files f join batches b on b.id = f.batch
           where b.stack = ? and f.state = 'ended' and f.exit_code not in (${NOT_RUN}, ${STOPPED}) and f.ended > ?
           order by f.ended desc limit 200)`,
        batch.stack,
        now() - KEEP_ENDED_MS
      );
      const averageFileSeconds = average === null ? null : Math.round(average);
      const share = Math.max(1, slots / Math.max(1, clients));
      return {
        filesLeft: Number(left),
        clientsSharing: Number(clients),
        slots,
        averageFileSeconds,
        estimateSeconds: averageFileSeconds === null ? null : Math.ceil(Number(left) / share) * averageFileSeconds
      };
    },

    /**
     * The batches not yet ended, with how many of their files wait, run and ended
     * @returns {{id: string, client: string, product: string, state: string, total: number, queued: number,
     *   running: number, ended: number}[]} Them, oldest first
     */
    activeBatches() {
      return /** @type {any[]} */ (
        db
          .prepare(
            `select b.id, b.client, b.product, b.state, b.total,
               sum(f.state = 'queued') as queued, sum(f.state = 'running') as running, sum(f.state = 'ended') as ended
             from batches b join files f on f.batch = b.id
             where b.state in ('uploading', 'queued', 'stopping')
             group by b.id order by b.created, b.rowid`
          )
          .all()
      ).map((row) => ({ ...row }));
    },

    /**
     * Put the service, or one worker, in maintenance, or take it out: the service takes no new batch, a worker no new
     * file, and what is under way goes to its end
     * @param {string|null} worker - The worker; null for the whole service
     * @param {string|null} reason - Why, shown to clients; null to end the maintenance
     * @returns {void}
     */
    setMaintenance(worker, reason) {
      const scope = worker === null ? 'service' : `worker:${worker}`;
      if (reason === null) {
        db.prepare('delete from maintenance where scope = ?').run(scope);
      } else {
        db.prepare(
          'insert into maintenance (scope, reason, since) values (?, ?, ?) on conflict (scope) do update set reason = excluded.reason'
        ).run(scope, reason, now());
      }
    },

    /**
     * Whether the service, or one worker, is in maintenance
     * @param {string|null} [worker] - The worker; null or none for the whole service
     * @returns {{reason: string, since: number}|null} Why and since when; null when it is not
     */
    maintenance(worker = null) {
      const row = db
        .prepare('select reason, since from maintenance where scope = ?')
        .get(worker === null ? 'service' : `worker:${worker}`);
      return row ? /** @type {any} */ ({ ...row }) : null;
    },

    /**
     * The workers in maintenance
     * @returns {string[]} Their names
     */
    workersInMaintenance() {
      return /** @type {{scope: string}[]} */ (
        db.prepare("select scope from maintenance where scope like 'worker:%' order by scope").all()
      ).map((row) => row.scope.slice('worker:'.length));
    },

    /** @returns {void} */
    close() {
      db.close();
    }
  };
}
