import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cpuTicks, filesToTake, machineReader, memoryOf, RESERVED_MEMORY, reservedCores } from '../src/worker/pace.js';
import { dependencyContext, dependencyFiles, notRoot, regularFiles, withoutInstallScripts } from '../src/worker/images.js';
import { commandOf } from '../src/shared/tools.js';

const IMAGES = path.resolve(import.meta.dirname, '../images');
const GB = 1024 ** 3;

/** The folders the tests made. */
const made = [];
after(() => made.forEach((folder) => fs.rmSync(folder, { recursive: true, force: true })));

/**
 * A folder of the test's own
 * @returns {string} Its path
 */
function folder() {
  const made1 = fs.mkdtempSync(path.join(os.tmpdir(), 'tihiro-checks-test-'));
  made.push(made1);
  return made1;
}

/**
 * A tar of files written for the test
 * @param {Record<string, string>} files - Each file's text, by its path
 * @param {(root: string) => void} [more] - Anything else to lay in the folder first
 * @returns {string} The tar
 */
function tarOf(files, more = () => {}) {
  const root = folder();
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  more(root);
  const tar = path.join(folder(), 'source.tar');
  execFileSync('tar', ['-cf', tar, '-C', root, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  return tar;
}

describe('the pace of a worker', () => {
  it('takes files while cores and memory are free, counting those still warming up as taken', () => {
    const machine = { cores: 14, memoryFree: 80 * GB, perFile: GB };
    // Given 16 files keeping 11.8 of 14 cores busy, then two more fit
    assert.equal(filesToTake({ ...machine, busyCores: 11.8, running: 16, warmingUp: 0 }), 2);
    // Given every core busy, then none
    assert.equal(filesToTake({ ...machine, busyCores: 14, running: 20, warmingUp: 0 }), 0);
    // Given files just started, then they count as the cores they will take
    assert.equal(filesToTake({ ...machine, busyCores: 4, running: 8, warmingUp: 8 }), 2);
    // Given memory for two more files only, then two
    assert.equal(filesToTake({ ...machine, memoryFree: 2.5 * GB, busyCores: 2, running: 4, warmingUp: 0 }), 2);
    // Given nothing running and the first reading not taken, then one file to start with, or as the cores say
    assert.equal(filesToTake({ ...machine, busyCores: null, running: 0, warmingUp: 0 }), 14);
    assert.equal(filesToTake({ cores: 1, memoryFree: 0.5 * GB, perFile: GB, busyCores: 1, running: 0, warmingUp: 0 }), 1);
    assert.equal(filesToTake({ cores: 1, memoryFree: 0, perFile: GB, busyCores: 1, running: 0, warmingUp: 0 }), 0);
  });

  it('leaves two cores to the system on a large machine, one on a small one, and 2 GB', () => {
    assert.deepEqual([16, 8, 2, 1].map((cores) => reservedCores(cores)), [2, 1, 1, 0]);
    const ticks = [
      { busy: 0, total: 0 },
      { busy: 400, total: 1600 }
    ];
    const read = machineReader({ cores: 16, ticks: () => ticks.shift() ?? null, memory: () => ({ total: 96 * GB, available: 40 * GB }) });
    assert.deepEqual(read(), { cores: 14, busyCores: 4, memoryFree: 40 * GB - RESERVED_MEMORY });
  });

  it('reads /proc/stat and /proc/meminfo as Linux writes them', () => {
    assert.deepEqual(cpuTicks('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3 4\n'), { busy: 150, total: 1000 });
    assert.equal(cpuTicks('nothing'), null);
    assert.deepEqual(memoryOf('MemTotal:       100 kB\nMemFree:  10 kB\nMemAvailable:   40 kB\n'), { total: 102400, available: 40960 });
  });
});

describe('the images of a batch', () => {
  it("takes a stack's dependency files, and none from what is not the product's", () => {
    const files = [
      'package.json',
      'package-lock.json',
      'client/package.json',
      'node_modules/x/package.json',
      'src/Api/Api.csproj',
      'src/Api/bin/Debug/Api.csproj',
      '.config/dotnet-tools.json',
      'Directory.Packages.props',
      'pyproject.toml',
      'requirements-dev.txt',
      'src/app.js'
    ];
    assert.deepEqual(dependencyFiles('node', files), ['client/package.json', 'package-lock.json', 'package.json']);
    assert.deepEqual(dependencyFiles('dotnet', files), [
      '.config/dotnet-tools.json',
      'Directory.Packages.props',
      'client/package.json',
      'package-lock.json',
      'package.json',
      'src/Api/Api.csproj'
    ]);
    assert.deepEqual(dependencyFiles('python', files), ['pyproject.toml', 'requirements-dev.txt']);
  });

  it('installs the dependencies without the scripts that need the code', () => {
    const text = JSON.stringify({ name: 'p', scripts: { postinstall: 'node scripts/x.js', test: 'node --test', prepare: 'husky' } });
    assert.deepEqual(JSON.parse(withoutInstallScripts(text)).scripts, { test: 'node --test' });
    assert.equal(withoutInstallScripts('not json'), 'not json');
  });

  it('names the dependency image after its files: the same lock, the same image; another lock, another', async () => {
    const lock = JSON.stringify({ lockfileVersion: 3, packages: {} });
    const manifest = JSON.stringify({ name: 'p', scripts: { postinstall: 'x' } });
    const one = await dependencyContext({
      stack: 'node',
      sourceTar: tarOf({ 'package.json': manifest, 'package-lock.json': lock, 'src/a.js': '1' }),
      imagesDir: IMAGES,
      context: folder()
    });
    const codeChanged = await dependencyContext({
      stack: 'node',
      sourceTar: tarOf({ 'package.json': manifest, 'package-lock.json': lock, 'src/a.js': '2', 'src/b.js': '3' }),
      imagesDir: IMAGES,
      context: folder()
    });
    const lockChanged = await dependencyContext({
      stack: 'node',
      sourceTar: tarOf({ 'package.json': manifest, 'package-lock.json': `${lock}\n`, 'src/a.js': '1' }),
      imagesDir: IMAGES,
      context: folder()
    });
    assert.match(one.tag, /^tihiro-checks-deps:node-[0-9a-f]{20}$/);
    assert.equal(codeChanged.tag, one.tag);
    assert.notEqual(lockChanged.tag, one.tag);
    assert.deepEqual(one.files, ['package-lock.json', 'package.json']);
  });

  it('takes only regular files out of the source: a link named like a lock file is left in it', async () => {
    const context = folder();
    const tar = tarOf({ 'package.json': '{}' }, (root) => fs.symlinkSync('/etc/hostname', path.join(root, 'package-lock.json')));
    assert.deepEqual(await regularFiles(tar), ['package.json']);
    const built = await dependencyContext({ stack: 'node', sourceTar: tar, imagesDir: IMAGES, context });
    assert.deepEqual(built.files, ['package.json']);
    assert.equal(fs.existsSync(path.join(context, 'deps', 'package-lock.json')), false);
    await assert.rejects(
      dependencyContext({ stack: 'python', sourceTar: tar, imagesDir: IMAGES, context: folder() }),
      /none of the files/
    );
  });

  it('runs no image as root, and each tool by its own command', () => {
    assert.deepEqual(['node', 'app', '1000:1000', '', 'root', '0', '0:0', 'root:root'].map(notRoot), [true, true, true, false, false, false, false, false]);
    assert.deepEqual(commandOf({ file: 'a.py', tool: 'mutmut', config: '.stryker-tmp/a.json', output: 'reports/a' }, 2), [
      'python',
      '/opt/tihiro/mutmut-file.py',
      '.stryker-tmp/a.json',
      '--report',
      'reports/a',
      '--workers',
      '2'
    ]);
  });
});
