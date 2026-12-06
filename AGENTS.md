# Instructions for AI agents

Read this before you use tihiro-checks from another repository, or change this one. [README.md](README.md) has the
full picture; this file holds what an agent must do and must not do.

## Use the service from a repository

### Before a batch

1. **Check that you have the address and a key.** Both come from the environment: `TIHIRO_CHECKS_URL` (or the name
   the repository uses, such as `TIHIRO_CHECK_SERVER`) and the client key, `tck_...`. If either is missing, stop and
   ask the person. Never create a key yourself. A person makes one with `tihiro-checks client add <name>` (README,
   "Get a client key").
2. **Never write the key anywhere.** It does not go into code, a commit, a log, a test fixture, a URL or a message.
   Read it from the environment, pass it to `checksClient`, and say only whether it is set.
3. **Check the service before sending work.** Call `client.health()`, which also refuses an API of another major
   version. Then call `client.whoami()`, which proves the key works. If either fails, run the checks locally, or report
   that the service is unreachable. Do not retry in a loop: the client already retries a service that does not answer.
4. **A service in maintenance takes no new batch.** `health()` then carries `maintenance: {reason, since}`, and
   `create` fails with status 503. Run the checks locally, or wait, and say why; do not turn maintenance off yourself.

### Make a batch

- **One entry per source file.** Each entry has a `tool` from the stack's list (`stryker-js`, `stryker-net`,
  `mutmut`) and the path of that file's own config. A command is never part of an entry: the service refuses anything
  but its own tools.
- **Each config mutates exactly one file.** Put it under `.stryker-tmp/`, and make it write its report under
  `reports/`, because only `reports/` comes back. For Stryker this means `mutate: [<file>]` and
  `jsonReporter.fileName: reports/...`. For Stryker.NET and mutmut, put the report in the entry's `output`, under
  `reports/`.
- **`files` lists what to send.** Send the code, the dependency files (`package.json`, `package-lock.json`, project
  files, `pyproject.toml`) and every config. Never send `node_modules`, `.env` files or other local keys. Sending what
  `git ls-files --cached --others --exclude-standard` lists, without `.env*` other than examples, is the safe default.
- **Set a file time limit.** `fileTimeoutSeconds` should cover the slowest file's initial test run plus its mutants. A
  file that runs out ends with exit code 124.

### Run and read it

```js
import { checksClient, runBatch } from 'tihiro-checks/client';

const client = checksClient({ url: process.env.TIHIRO_CHECKS_URL, key: process.env.TIHIRO_CHECKS_KEY });
await client.health();
const { state, results } = await runBatch({ client, cwd, product, stack, fileTimeoutSeconds, files, entries });
```

- **Each file's reports** are unpacked into `cwd` as soon as the file ends. `results` gives every file's exit code,
  seconds and output.
- **Exit 0** means the tool ran, whatever its mutants did. Read the score from the report, not from the exit code.
- **Exit 124** means the file ran out of time.
- **Exit 70** means the batch's image did not build, or the file was lost three times. The file's `log` says why.
- **Exit 143** means the batch was stopped.
- **`unpacked` not empty** means the reports held something other than files under `reports/` and were left out.
  Treat that file as not run.
- **When the connection drops,** do not send the batch again. Follow it again with
  `followBatch({ client, cwd, id })`, using the id from `onBatch`. The service keeps a batch for a day after it ends.
- **When you are done with a batch,** stop it with `client.stop(id)`, or remove it with `client.forget(id)`. `runBatch`
  forgets a batch at its end unless `keep: true` is passed.

### What not to do

- **Do not make the service do more.** Do not ask it to run tests, builds or scripts other than the mutation tools, and
  do not change a client's limits. Those changes belong in this repository.
- **Do not take the machine for yourself.** Do not send many batches of the same product at once: a later batch does
  not cancel an earlier one. Stop the earlier batch first.
- **Do not wrap the service.** Do not put a proxy in front of it or reach the Docker of its machine.

## Change this repository

- Node 24, ESM, JSDoc on every function, no dependencies. Run `npm test` before every commit.
- **Mind the security boundaries.** `src/shared/tools.js` decides what can run. `src/worker/images.js` decides what is
  taken out of a source and how images are built. `src/worker/docker.js` decides the limits of a file's container
  (`--network none`, `--cap-drop ALL`, `no-new-privileges`, not root). A change there needs a test that holds the
  boundary.
- **Versions follow semver.** Once a client depends on a tag, a changed API answer or route is a major version.
  `API_VERSION` in `src/coordinator/server.js` and `API_MAJOR` in `client/index.js` move together.
- **Keep the README's API table and this file true** in the same commit as the change.
- **Never commit a key.** Tests make their keys at run time.
