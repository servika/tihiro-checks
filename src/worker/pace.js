import fs from 'node:fs';
import os from 'node:os';

/**
 * How many files a worker runs at once: as many as the machine has room for, less what is left to the system. Every
 * few seconds it reads the machine's busy cores and available memory and takes another file while both are free, so
 * a larger machine runs more, and one busy with something else fewer, with nothing to set.
 *
 * The worker runs in a container, but /proc/stat and /proc/meminfo are the host's: what it reads is the whole machine,
 * the files' containers and whatever else runs there included.
 */

/**
 * The cores left to the system: two, one on a machine of eight or fewer
 * @param {number} [cores] - The machine's
 * @returns {number} Them
 */
export function reservedCores(cores = os.availableParallelism()) {
  return cores > 8 ? 2 : cores > 1 ? 1 : 0;
}

/** The memory left to the system, bytes. */
export const RESERVED_MEMORY = 2 * 1024 ** 3;

/** What a file is taken to need, bytes, by stack: a file of a Node product took 0.6 GB (05.12.2026). */
export const FILE_BYTES = Object.freeze({ node: 1024 ** 3, dotnet: 2 * 1024 ** 3, python: 1024 ** 3 });

/** How long a file just started is taken to be still growing to its core and memory. */
export const WARM_UP_MS = 30_000;

/** The most files at once per core, whatever looks free: a bound on a reading gone wrong. */
const MOST_PER_CORE = 2;

/**
 * How many more files to take now
 * @param {Object} now - What the machine has and does
 * @param {number} now.cores - Its cores, less those left to the system
 * @param {number|null} now.busyCores - The cores in use over the last tick, everything on the machine; null before the
 *   first reading
 * @param {number} now.memoryFree - The memory still available beyond what is left to the system, bytes
 * @param {number} now.perFile - What one file is taken to need, bytes
 * @param {number} now.running - Files running here
 * @param {number} now.warmingUp - Of them, those started within WARM_UP_MS
 * @returns {number} How many to take: one at least when none runs and the machine is not out of memory
 */
export function filesToTake({ cores, busyCores, memoryFree, perFile, running, warmingUp }) {
  // A file still warming up will soon take a core and its memory: counted as taken already.
  const idleCores = cores - (busyCores ?? 0) - warmingUp;
  const freeMemory = memoryFree - warmingUp * perFile;
  const more = Math.min(Math.floor(idleCores), Math.floor(freeMemory / perFile), cores * MOST_PER_CORE - running);
  return Math.max(more, running === 0 && memoryFree > 0 ? 1 : 0, 0);
}

/**
 * The machine's CPU time so far, from /proc/stat
 * @param {string} [text] - Its text; read from /proc when not given
 * @returns {{busy: number, total: number}|null} Ticks busy and in all; null where there is no /proc
 */
export function cpuTicks(text) {
  let stat = text;
  if (stat === undefined) {
    try {
      stat = fs.readFileSync('/proc/stat', 'utf8');
    } catch {
      return null;
    }
  }
  const line = /^cpu\s+(.+)$/m.exec(stat);
  if (!line) {
    return null;
  }
  const ticks = line[1].trim().split(/\s+/).map(Number);
  const total = ticks.slice(0, 8).reduce((sum, one) => sum + one, 0);
  // idle and iowait are the 4th and 5th.
  return { busy: total - ticks[3] - (ticks[4] ?? 0), total };
}

/**
 * The machine's available memory, from /proc/meminfo
 * @param {string} [text] - Its text; read from /proc when not given
 * @returns {{total: number, available: number}} Bytes; from os where there is no /proc
 */
export function memoryOf(text) {
  let info = text;
  if (info === undefined) {
    try {
      info = fs.readFileSync('/proc/meminfo', 'utf8');
    } catch {
      return { total: os.totalmem(), available: os.freemem() };
    }
  }
  const kib = (/** @type {string} */ name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(info)?.[1] ?? 0) * 1024;
  return { total: kib('MemTotal'), available: kib('MemAvailable') };
}

/**
 * A reader of the machine that remembers its last reading, for the busy cores between two
 * @param {{cores?: number, ticks?: () => {busy: number, total: number}|null, memory?: () => {total: number,
 *   available: number}}} [sources] - Where the readings come from
 * @returns {() => {cores: number, busyCores: number|null, memoryFree: number}} What the machine has now
 */
export function machineReader({ cores = os.availableParallelism(), ticks = cpuTicks, memory = memoryOf } = {}) {
  let last = ticks();
  return () => {
    const reading = ticks();
    let busyCores = null;
    if (reading && last && reading.total > last.total) {
      busyCores = ((reading.busy - last.busy) / (reading.total - last.total)) * cores;
    }
    last = reading ?? last;
    const { available } = memory();
    return {
      cores: cores - reservedCores(cores),
      busyCores: busyCores === null ? null : Math.max(0, busyCores),
      memoryFree: Math.max(0, available - RESERVED_MEMORY)
    };
  };
}
