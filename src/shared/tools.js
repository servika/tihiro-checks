/**
 * What a batch may ask for: the stacks there is an image for, the mutation tools of each and the command that runs a
 * tool over one file. A batch names a tool and its config, never a command: the command is this table's, so code sent
 * by a client - written by agents, as a rule - cannot choose what runs.
 */

/** The stacks there is a test image for (images/<stack>.*.Dockerfile). */
export const STACKS = Object.freeze(['node', 'dotnet', 'python']);

/** The mutation tools, by name: the stacks whose image has each, and its command over one file's config. */
export const TOOLS = Object.freeze({
  // Stryker for JavaScript and TypeScript: the config names the one file and the report.
  'stryker-js': {
    stacks: ['node', 'dotnet'],
    /** @type {(config: string, output: string, workers: number) => string[]} */
    argv: (config, output, workers) => ['npx', 'stryker', 'run', config, '--concurrency', String(workers)]
  },
  // Stryker.NET, a local tool of the product: the report goes to <output>/reports/mutation-report.json.
  'stryker-net': {
    stacks: ['dotnet'],
    /** @type {(config: string, output: string, workers: number) => string[]} */
    argv: (config, output, workers) => [
      'dotnet',
      'stryker',
      '--config-file',
      config,
      '--output',
      output,
      '--concurrency',
      String(workers)
    ]
  },
  // mutmut, through the adapter that runs it over one file and writes the report in Stryker's shape to <output>.
  mutmut: {
    stacks: ['python'],
    /** @type {(config: string, output: string, workers: number) => string[]} */
    argv: (config, output, workers) => [
      'python',
      '/opt/tihiro/mutmut-file.py',
      config,
      '--report',
      output,
      '--workers',
      String(workers)
    ]
  }
});

/** A config or an output a batch may name: in the folders a batch writes, without a step up. */
const BATCH_PATH = /^(?:\.stryker-tmp|reports)\/(?!.*\.\.)[A-Za-z0-9._/-]{1,300}$/;

/** A product's name, as its client gives it. */
export const PRODUCT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The longest a file may run, seconds. */
export const MAX_FILE_SECONDS = 48 * 3600;

/** The most files one batch may hold. */
export const MAX_FILES = 5000;

/**
 * @typedef {Object} FileEntry
 * @property {string} file - The source file, as the product names it; a label only
 * @property {string} tool - The mutation tool, a key of TOOLS
 * @property {string} config - Its config, under .stryker-tmp/ or reports/
 * @property {string} [output] - Where it writes, under reports/
 */

/**
 * @typedef {Object} BatchRequest
 * @property {string} product - The product's name
 * @property {string} stack - The stack whose image runs it
 * @property {number} fileTimeoutSeconds - The limit of one file
 * @property {FileEntry[]} files - The files, in the order they are wanted
 */

/**
 * Read a batch a client asks for, refusing anything it may not ask for
 * @param {unknown} body - The request's JSON
 * @returns {BatchRequest} The batch, with only the fields it may hold
 * @throws {Error} With what is wrong, for the client to read
 */
export function readBatchRequest(body) {
  const request = /** @type {Record<string, unknown>} */ (body && typeof body === 'object' ? body : {});
  const { product, stack, fileTimeoutSeconds, files } = request;
  if (typeof product !== 'string' || !PRODUCT_NAME.test(product)) {
    throw new Error('product is 1-63 of a-z, 0-9 and -, starting with a letter or digit');
  }
  if (typeof stack !== 'string' || !STACKS.includes(stack)) {
    throw new Error(`stack is one of ${STACKS.join(', ')}`);
  }
  if (!Number.isInteger(fileTimeoutSeconds) || Number(fileTimeoutSeconds) < 1 || Number(fileTimeoutSeconds) > MAX_FILE_SECONDS) {
    throw new Error(`fileTimeoutSeconds is a whole number from 1 to ${MAX_FILE_SECONDS}`);
  }
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) {
    throw new Error(`files is a list of 1 to ${MAX_FILES}`);
  }
  return {
    product,
    stack,
    fileTimeoutSeconds: Number(fileTimeoutSeconds),
    files: files.map((entry, index) => readEntry(entry, stack, index))
  };
}

/**
 * Read one file of a batch
 * @param {unknown} entry - What the client sent
 * @param {string} stack - The batch's stack
 * @param {number} index - Its place, for the message
 * @returns {FileEntry} The entry, with only the fields it may hold
 * @throws {Error} With what is wrong
 */
function readEntry(entry, stack, index) {
  const { file, tool, config, output } = /** @type {Record<string, unknown>} */ (
    entry && typeof entry === 'object' ? entry : {}
  );
  if (typeof file !== 'string' || !/^\S{1,500}$/.test(file)) {
    throw new Error(`files[${index}].file is a path without spaces`);
  }
  const known = typeof tool === 'string' && Object.hasOwn(TOOLS, tool) ? TOOLS[/** @type {keyof TOOLS} */ (tool)] : null;
  if (!known || !known.stacks.includes(stack)) {
    throw new Error(`files[${index}].tool is not a mutation tool of the ${stack} image`);
  }
  if (typeof config !== 'string' || !BATCH_PATH.test(config)) {
    throw new Error(`files[${index}].config is not under .stryker-tmp/ or reports/`);
  }
  if (output !== undefined && (typeof output !== 'string' || !output.startsWith('reports/') || !BATCH_PATH.test(output))) {
    throw new Error(`files[${index}].output is not under reports/`);
  }
  return { file, tool: /** @type {string} */ (tool), config, ...(output === undefined ? {} : { output }) };
}

/**
 * The command that runs one file in its container
 * @param {FileEntry} entry - The file
 * @param {number} workers - The tool's workers
 * @returns {string[]} The program and its arguments
 */
export function commandOf(entry, workers) {
  return TOOLS[/** @type {keyof TOOLS} */ (entry.tool)].argv(entry.config, entry.output ?? '', workers);
}
