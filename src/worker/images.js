import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The images a batch runs in, two for each: the image of its dependencies, built once for each stack and set of
 * dependency files and kept, and the batch's own, its code on top, built for the batch and removed after it. A product
 * whose lock file did not change since its last batch does not install its dependencies again.
 *
 * Both are built from the stack's Dockerfiles here (images/), never from one that comes with the code: the code is
 * written by agents. The source is never unpacked on the machine: the dependency files are taken out of it one by one,
 * regular files only, and the rest is unpacked inside the build.
 */

/** The files a stack's dependencies are installed from, by their path in the source. */
const DEPENDENCY_FILES = Object.freeze({
  node: [/^(?:[^/]+\/)*package\.json$/, /^package-lock\.json$/, /^\.npmrc$/],
  dotnet: [
    /^(?:[^/]+\/)*package\.json$/,
    /^package-lock\.json$/,
    /^\.npmrc$/,
    /\.(?:csproj|fsproj|sln|slnx)$/,
    /(?:^|\/)(?:Directory\.(?:Build|Packages)\.(?:props|targets)|[Nn]u[Gg]et\.[Cc]onfig|global\.json|packages\.lock\.json)$/,
    /^\.config\/dotnet-tools\.json$/
  ],
  python: [/^pyproject\.toml$/, /^requirements[^/]*\.txt$/]
});

/** Folders whose files are never dependency files of the product. */
const NOT_THE_PRODUCTS = /(?:^|\/)(?:node_modules|bin|obj|\.git|\.stryker-tmp|reports)\//;

/** The scripts of a package that npm runs as it installs it: run with the code, not with the dependencies. */
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish'];

/** The files of images/ each stack's dependency image takes besides its Dockerfile. */
const IMAGE_FILES = Object.freeze({
  node: ['run-install-scripts.mjs'],
  dotnet: ['run-install-scripts.mjs'],
  python: ['mutmut-file.py', 'python-deps.py']
});

/**
 * Run a program and take what it says
 * @param {string} program - The program
 * @param {string[]} args - Its arguments
 * @returns {Promise<{code: number|null, stdout: string}>} How it ended and its output
 */
function capture(program, args) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => resolve({ code: null, stdout: '' }));
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') }));
  });
}

/**
 * The regular files of a tar, by their names
 * @param {string} tarFile - The tar
 * @returns {Promise<string[]>} Them; an empty list when it cannot be read
 */
export async function regularFiles(tarFile) {
  const [verbose, names] = await Promise.all([capture('tar', ['-tvf', tarFile]), capture('tar', ['-tf', tarFile])]);
  if (verbose.code !== 0 || names.code !== 0) {
    return [];
  }
  const kinds = verbose.stdout.split('\n').filter(Boolean);
  const files = names.stdout.split('\n').filter(Boolean);
  // A name with a line break would put the two lists out of step: such a tar gives nothing.
  if (kinds.length !== files.length) {
    return [];
  }
  return files
    .map((name, index) => ({ name: name.replace(/^\.\//, ''), regular: kinds[index].startsWith('-') }))
    .filter(({ name, regular }) => regular && !name.startsWith('/') && !`/${name}/`.includes('/../'))
    .map(({ name }) => name);
}

/**
 * The dependency files of a stack among a source's files
 * @param {string} stack - The stack
 * @param {string[]} files - The source's regular files
 * @returns {string[]} Those the dependencies are installed from, sorted
 */
export function dependencyFiles(stack, files) {
  const patterns = DEPENDENCY_FILES[/** @type {keyof DEPENDENCY_FILES} */ (stack)] ?? [];
  return files
    .filter((file) => !NOT_THE_PRODUCTS.test(file) && patterns.some((pattern) => pattern.test(file)))
    .sort();
}

/**
 * A package.json without the scripts npm runs as it installs: they may need the code, which comes later
 * @param {string} text - The file
 * @returns {string} It without them; as it was when it is not JSON
 */
export function withoutInstallScripts(text) {
  try {
    const manifest = JSON.parse(text);
    if (manifest && typeof manifest.scripts === 'object' && manifest.scripts) {
      for (const name of INSTALL_SCRIPTS) {
        delete manifest.scripts[name];
      }
    }
    return `${JSON.stringify(manifest, null, 2)}\n`;
  } catch {
    return text;
  }
}

/**
 * Lay out the context of a dependency image, and name the image after what it holds
 * @param {Object} options - What it is made of
 * @param {string} options.stack - The stack
 * @param {string} options.sourceTar - The batch's source
 * @param {string} options.imagesDir - This service's images/
 * @param {string} options.context - An empty folder for the context
 * @returns {Promise<{tag: string, dockerfile: string, files: string[]}>} The image's tag, its Dockerfile, and the
 *   dependency files it is built from
 * @throws {Error} When the source cannot be read or has none of the stack's dependency files
 */
export async function dependencyContext({ stack, sourceTar, imagesDir, context }) {
  const files = dependencyFiles(stack, await regularFiles(sourceTar));
  if (files.length === 0) {
    throw new Error(`the source has none of the files a ${stack} product's dependencies come from`);
  }
  const deps = path.join(context, 'deps');
  fs.mkdirSync(deps, { recursive: true });
  const list = path.join(context, 'files.list');
  fs.writeFileSync(list, `${files.join('\n')}\n`);
  const unpacked = await capture('tar', ['-xf', sourceTar, '-C', deps, '--no-same-owner', '--no-same-permissions', '-T', list]);
  fs.rmSync(list);
  if (unpacked.code !== 0) {
    throw new Error('the dependency files could not be taken out of the source');
  }
  const digest = createHash('sha256').update(`${stack}\0`);
  const dockerfile = path.join(imagesDir, `${stack}.deps.Dockerfile`);
  digest.update(fs.readFileSync(dockerfile));
  for (const extra of IMAGE_FILES[/** @type {keyof IMAGE_FILES} */ (stack)]) {
    fs.copyFileSync(path.join(imagesDir, extra), path.join(context, extra));
    digest.update(`\0${extra}\0`).update(fs.readFileSync(path.join(imagesDir, extra)));
  }
  for (const file of files) {
    const target = path.join(deps, file);
    if (path.basename(file) === 'package.json') {
      fs.writeFileSync(target, withoutInstallScripts(fs.readFileSync(target, 'utf8')));
    }
    digest.update(`\0${file}\0`).update(fs.readFileSync(target));
  }
  return { tag: `tihiro-checks-deps:${stack}-${digest.digest('hex').slice(0, 20)}`, dockerfile, files };
}

/**
 * Whether an image's user is one other than root
 * @param {string} user - The image's user, as docker inspect gives it
 * @returns {boolean} True when it names one, and it is not root
 */
export function notRoot(user) {
  const name = user.split(':')[0];
  return name !== '' && name !== 'root' && name !== '0';
}
