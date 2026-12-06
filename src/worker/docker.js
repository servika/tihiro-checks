import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

/**
 * The Docker a worker drives, through the docker CLI on the machine's socket. Each operation is one command, so a test
 * gives the worker a fake of the same shape instead.
 */

/**
 * @typedef {Object} RunSpec
 * @property {string} name - The container's name
 * @property {string} image - Its image
 * @property {Record<string, string>} labels - Its labels
 * @property {Record<string, string>} env - Its environment
 * @property {string[]} command - What it runs
 * @property {{memory: string, cpus: number, pids: number, tmp: string, shm: string}} limits - What it may use
 */

/**
 * @typedef {Object} Docker
 * @property {(args: {context: string, dockerfile: string, tag: string, buildArgs?: Record<string, string>,
 *   logFile: string}) => Promise<boolean>} build - Build an image; its output to logFile
 * @property {(tag: string) => Promise<boolean>} imageExists - Whether an image is there
 * @property {(tag: string) => Promise<string>} imageUser - The user an image runs as
 * @property {(tag: string) => Promise<void>} removeImage - Remove an image
 * @property {(label: string) => Promise<{tag: string, created: string}[]>} images - Images with a label
 * @property {(spec: RunSpec) => Promise<boolean>} start - Start a container in the background
 * @property {(name: string) => Promise<number|null>} wait - Wait for a container to end; its exit code, null when it is
 *   gone
 * @property {(name: string, file: string) => Promise<void>} logs - Its output, to a file
 * @property {(name: string, file: string) => Promise<boolean>} copyReports - Its /app/reports, as a gzipped tar, to a
 *   file; false when it has none
 * @property {(name: string) => Promise<void>} remove - Remove a container, running or not
 * @property {(label: string) => Promise<{name: string, labels: Record<string, string>}[]>} containers - Containers
 *   with a label, running or not
 * @property {() => Promise<void>} pruneBuildCache - Drop build cache not used for a week
 */

/**
 * Run a program
 * @param {string[]} args - The docker CLI's arguments
 * @param {{out?: number, timeoutMs?: number}} [options] - Where its output goes (a file descriptor), and its limit
 * @returns {Promise<{code: number|null, stdout: string, stderr: string}>} How it ended and what it said
 */
function docker(args, { out, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', out ?? 'pipe', out ?? 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout = `${stdout}${chunk}`.slice(-1_000_000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8000);
    });
    const timer = timeoutMs > 0 ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr: error.message });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * The machine's Docker, through its CLI
 * @returns {Docker} It
 */
export function dockerCli() {
  return {
    async build({ context, dockerfile, tag, buildArgs = {}, logFile }) {
      const out = fs.openSync(logFile, 'w');
      try {
        const args = ['build', '--progress=plain', '-f', dockerfile, '-t', tag];
        for (const [name, value] of Object.entries(buildArgs)) {
          args.push('--build-arg', `${name}=${value}`);
        }
        const { code } = await docker([...args, context], { out });
        return code === 0;
      } finally {
        fs.closeSync(out);
      }
    },

    async imageExists(tag) {
      return (await docker(['image', 'inspect', tag], { timeoutMs: 30_000 })).code === 0;
    },

    async imageUser(tag) {
      return (await docker(['image', 'inspect', '-f', '{{.Config.User}}', tag], { timeoutMs: 30_000 })).stdout.trim();
    },

    async removeImage(tag) {
      await docker(['rmi', tag], { timeoutMs: 120_000 });
    },

    async images(label) {
      const { stdout } = await docker(
        ['image', 'ls', '--filter', `label=${label}`, '--format', '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}'],
        { timeoutMs: 30_000 }
      );
      return stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [tag, created] = line.split('\t');
          return { tag, created };
        });
    },

    async start({ name, image, labels, env, command, limits }) {
      const args = ['run', '-d', '--name', name];
      for (const [label, value] of Object.entries(labels)) {
        args.push('--label', `${label}=${value}`);
      }
      args.push(
        '--init',
        '--network',
        'none',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        limits.memory,
        '--memory-swap',
        limits.memory,
        '--cpus',
        String(limits.cpus),
        '--pids-limit',
        String(limits.pids),
        '--shm-size',
        limits.shm,
        '--tmpfs',
        `/tmp:rw,exec,size=${limits.tmp}`
      );
      for (const [variable, value] of Object.entries(env)) {
        args.push('--env', `${variable}=${value}`);
      }
      return (await docker([...args, image, ...command], { timeoutMs: 120_000 })).code === 0;
    },

    async wait(name) {
      const { code, stdout } = await docker(['wait', name]);
      const exit = Number.parseInt(stdout.trim(), 10);
      return code === 0 && Number.isInteger(exit) ? exit : null;
    },

    async logs(name, file) {
      const out = fs.openSync(file, 'w');
      try {
        await docker(['logs', name], { out, timeoutMs: 120_000 });
      } finally {
        fs.closeSync(out);
      }
    },

    async copyReports(name, file) {
      const child = spawn('docker', ['cp', `${name}:/app/reports`, '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const ended = new Promise((resolve) => child.on('close', resolve));
      try {
        await pipeline(child.stdout, zlib.createGzip({ level: 1 }), fs.createWriteStream(file));
      } catch {
        fs.rmSync(file, { force: true });
        return false;
      }
      if ((await ended) !== 0) {
        fs.rmSync(file, { force: true });
        return false;
      }
      return true;
    },

    async remove(name) {
      await docker(['rm', '-f', name], { timeoutMs: 120_000 });
    },

    async containers(label) {
      const { stdout } = await docker(['ps', '-a', '--filter', `label=${label}`, '--format', '{{.Names}}\t{{.Labels}}'], {
        timeoutMs: 30_000
      });
      return stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [name, labels = ''] = line.split('\t');
          return {
            name,
            labels: Object.fromEntries(
              labels
                .split(',')
                .map((pair) => pair.split('='))
                .filter((pair) => pair.length === 2)
            )
          };
        });
    },

    async pruneBuildCache() {
      await docker(['builder', 'prune', '-f', '--filter', 'until=168h'], { timeoutMs: 600_000 });
    }
  };
}
