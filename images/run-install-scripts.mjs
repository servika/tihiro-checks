// Run, over a product's code, the scripts npm would have run as it installed the product: preinstall, install,
// postinstall and prepare, of the root package and of each of its workspaces, in that order. The image of the
// product's dependencies was built without them, as they may need the code (deps Dockerfiles).
//
//   node /opt/tihiro/run-install-scripts.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];

/**
 * A package's manifest
 * @param {string} folder - The package's folder
 * @returns {{scripts?: Record<string, string>, workspaces?: string[]|{packages?: string[]}}|null} It; null when none
 */
function manifestOf(folder) {
  const file = path.join(folder, 'package.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

const root = manifestOf('.');
if (!root) {
  process.exit(0);
}
const patterns = Array.isArray(root.workspaces) ? root.workspaces : (root.workspaces?.packages ?? []);
const folders = [
  '.',
  ...patterns.flatMap((pattern) => fs.globSync(pattern).filter((folder) => fs.existsSync(path.join(folder, 'package.json'))))
];
for (const folder of folders) {
  const scripts = manifestOf(folder)?.scripts ?? {};
  for (const script of SCRIPTS.filter((name) => scripts[name])) {
    console.log(`> ${folder}: npm run ${script}`);
    const { status } = spawnSync('npm', ['run', script], { cwd: folder, stdio: 'inherit' });
    if (status !== 0) {
      process.exit(status ?? 1);
    }
  }
}
