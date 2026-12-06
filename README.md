# tihiro-checks

A queue for mutation testing. You send a product's code and a list of files. The service runs each file in a container
of its own, and gives each file's reports back as soon as the file ends. It runs on one machine or on several. Clients
need only an address and a key: they do not build images or keep machines of their own.

It runs Stryker for JavaScript and TypeScript, Stryker.NET and mutmut. Every tool's report has the shape of
[mutation-testing-elements](https://github.com/stryker-mutator/mutation-testing-elements), mutmut's included.

```mermaid
flowchart LR
    Client["Client (client/)"] -->|"HTTP: code + files"| Coordinator["Coordinator: queue, keys"]
    Coordinator -->|"a file"| W1["Worker, machine 1"]
    Coordinator -->|"a file"| W2["Worker, machine 2"]
    W1 -->|"report + log"| Coordinator
    W2 -->|"report + log"| Coordinator
    Coordinator -->|"each file's reports, as it ends"| Client
```

## Start it

You need a Linux machine with Docker.

```bash
docker build -t tihiro-checks https://github.com/servika/tihiro-checks.git
docker run -d --name tihiro-checks --restart unless-stopped -p 8480:8480 \
  -v /var/run/docker.sock:/var/run/docker.sock -v tihiro-checks:/data tihiro-checks
docker logs tihiro-checks   # the first client key, shown once
```

This starts the coordinator, and a worker on the same machine. The worker uses all of the machine except 2 cores and
2 GB, which stay with the system. It reads the load every 5 seconds and takes more files while cores and memory are
free, so a larger machine runs more files at once with nothing to configure.

| Command (`docker exec tihiro-checks ...`) | What it does |
| --- | --- |
| `tihiro-checks client add <name> [--max-files N]` | Creates a key for another client, shown once. `--max-files` limits how many of its files run at once |
| `tihiro-checks worker add <name>` | Creates a key for a worker on another machine |
| `tihiro-checks keys` | Lists the keys, without the keys themselves |
| `tihiro-checks key remove <name>` | Revokes a key |
| `tihiro-checks maintenance on [reason]` | Takes no new batch; what is queued and running goes to its end |
| `tihiro-checks maintenance on --worker <name> [reason]` | One machine takes no new file; the others carry on |
| `tihiro-checks maintenance off [--worker <name>]` | Back at work |
| `tihiro-checks maintenance` | Whether it is on, and how many files still wait and run |

### Get a client key

A client needs two values: the coordinator's address, `http://<machine>:8480`, and a client key, `tck_...`.

1. **The first key.** The coordinator prints one on its first start, under "The first client key, shown once". Read it
   with `docker logs tihiro-checks`, or in Portainer under Containers, tihiro-checks, then Logs.
2. **A key per client.** Run `tihiro-checks client add <name>` inside the container. With the command line, that is
   `docker exec tihiro-checks tihiro-checks client add ai-factory`. In Portainer, open Containers, tihiro-checks, then
   Console, connect with `/bin/sh`, and run `tihiro-checks client add ai-factory`. The key is printed once. Copy it
   before you close the console, because the coordinator keeps only its digest and cannot show it again.
3. **Where to put it.** Put the key in the client's environment, never in a repository:

   ```bash
   TIHIRO_CHECKS_URL=http://<machine>:8480
   TIHIRO_CHECKS_KEY=tck_...
   ```

   A client may use other names for these variables. AI-factory, for example, reads `TIHIRO_CHECK_SERVER` and
   `TIHIRO_CHECK_SERVICE_KEY`.
4. **A leaked key.** Revoke it with `tihiro-checks key remove <name>` and give the client a new one.

### Update or restart without breaking batches

1. `docker exec tihiro-checks tihiro-checks maintenance on "update to 0.2"`. A new batch is refused with 503 and the
   reason, so a client runs its checks elsewhere; batches already sent go on.
2. Wait for the log's `[queue]` line to say `drained, safe to restart`, or for `tihiro-checks maintenance` to say so.
3. Restart or replace the container, then `tihiro-checks maintenance off`. Maintenance is kept in `/data`, so it
   outlives the restart until you turn it off.

A worker restarted mid-file takes up its running containers again, so a restart without draining loses no file either;
maintenance is for when you would rather not rely on that. For one machine, use `--worker <name>`: it finishes its
files and the other machines take the queue.

### Add a machine

To add a machine, give it a worker key and point it at the coordinator:

```bash
docker run -d --name tihiro-checks-worker --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock -v tihiro-checks:/data \
  -e TIHIRO_CHECKS_WORKER_NAME=<name> -e TIHIRO_CHECKS_WORKER_KEY=<worker key> \
  tihiro-checks worker http://<coordinator>:8480
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TIHIRO_CHECKS_PORT` | `8480` | Port of the coordinator |
| `TIHIRO_CHECKS_TLS_CERT`, `TIHIRO_CHECKS_TLS_KEY` | none | PEM files. With both set, the coordinator serves HTTPS |
| `TIHIRO_CHECKS_LOCAL_WORKER` | on | `off` runs a coordinator without a worker beside it |
| `TIHIRO_CHECKS_WORKER_NAME` | host name | How the worker is listed |

## Use it from a repository

```bash
npm install github:servika/tihiro-checks#v0.1.0
```

```js
import { checksClient, runBatch } from 'tihiro-checks/client';

const client = checksClient({ url: process.env.TIHIRO_CHECKS_URL, key: process.env.TIHIRO_CHECKS_KEY });
const { results } = await runBatch({
  client,
  cwd: '/path/to/product',
  product: 'my-product',
  stack: 'node', // node | dotnet | python
  fileTimeoutSeconds: 1800,
  files: ['package.json', 'package-lock.json', 'src/money.js', '.stryker-tmp/money.json'], // what to send
  entries: [{ file: 'src/money.js', tool: 'stryker-js', config: '.stryker-tmp/money.json' }],
  onFile: (result) => console.log(result.file, result.exitCode) // its reports are already in cwd
});
```

- **Configs.** Each entry names a mutation tool and that file's config, under `.stryker-tmp/` or `reports/`. The config
  must point the tool at the one file and write the report under `reports/`.
- **Reports.** Whatever the run writes under `reports/` comes back into `cwd`.
- **What to send.** Send the code and the dependency files, not `node_modules`.

| Stack | Tool | Dependencies come from |
| --- | --- | --- |
| `node` | `stryker-js` | `package.json` files, `package-lock.json` |
| `dotnet` | `stryker-net`, `stryker-js` | the above, plus project files, `Directory.*.props`, `.config/dotnet-tools.json` |
| `python` | `mutmut` (through `images/mutmut-file.py`) | `pyproject.toml`, `requirements*.txt` |

## How it works

- **Two images per batch.** The first holds the dependencies. It is named after a digest of the dependency files, so a
  product whose lock file did not change since its last batch does not install them again. Such an image is removed
  after a week without use. The second image is the batch's code on top of the first. It is removed 10 minutes after
  the batch's last file on that machine.
- **One container per file.** Each container has no network, no capabilities and no root, with
  `no-new-privileges`, limits on memory, CPU and processes, and the file's time limit (exit 124 when it runs out).
  Dependencies are installed while the images are built, and that build has network; the runs have none.
- **A queue of files, shared by client.** A worker takes the next file of any batch. The client with the fewest files
  running goes first, then its batch with the fewest, so ten repositories share the machines evenly, and one that sends
  many batches gets no more than one that sends a single batch. A client holds at most 20 batches not yet ended and
  at most `--max-files` files running.
- **An estimate.** A batch's `outlook` says how many files of its client are left up to and with it, how many clients
  share the machines, and, from the files of its stack that ended in the last day, about how long it will take. The
  coordinator's `[queue]` log line shows it as `about N min left`.
- **Restarts.**
  - The coordinator keeps its state in SQLite on its volume, so a restart or an update does not stop a batch.
  - A worker that restarts finds the containers it started by their labels and reports them.
  - A file whose worker stays silent for 3 minutes goes back to the queue, at most 3 times.
- **Results.** Each file's reports wait on the coordinator until the client deletes the batch, or for 24 hours after
  the batch ends.

## Security

- **The code is untrusted.** It is often written by agents. Images are built only from this repository's Dockerfiles
  (`images/`). A batch names a tool from a fixed table (`src/shared/tools.js`), never a command. Dependency files are
  taken out of the source one at a time, regular files only, and the rest is unpacked only inside the build.
- **Keys.**
  - Every request except `GET /v1/health` carries a key (`Authorization: Bearer <key>`).
  - The coordinator keeps only a SHA-256 digest of each key.
  - A client sees only its own batches; a worker key cannot submit batches.
- **The Docker socket.** The service drives the machine's Docker, so whoever controls it controls the machine. Run it
  on a machine dedicated to tests. Serve it over HTTPS (`TIHIRO_CHECKS_TLS_*`, or a reverse proxy) when it is reachable
  from beyond a private network.

## API

All paths are under `/v1`, and every body is JSON unless the table says otherwise.

| Method and path | Who | Body | Answer |
| --- | --- | --- | --- |
| `GET /health` | anyone | | `{ok, api, version, maintenance}`; `maintenance` is `{reason, since}` or null |
| `GET /whoami` | key | | `{role, name}` |
| `GET /status` | key | | the workers, and the files queued and running |
| `POST /batches` | client | `{product, stack, fileTimeoutSeconds, files: [{file, tool, config, output?}]}` | `{id}`; 503 in maintenance; 429 while the client holds 20 batches not yet ended |
| `PUT /batches/:id/source` | client | the source, a tar | 204; the batch is queued |
| `GET /batches/:id` | client | | the batch, each of its files, and `outlook`: `{filesLeft, clientsSharing, slots, averageFileSeconds, estimateSeconds}` |
| `GET /batches/:id/log?after=N&wait=S` | client | | the log lines after line N; waits up to S seconds for one |
| `GET /batches/:id/files/:idx/reports` | client | | the file's `reports/` as a gzipped tar; 204 when it wrote none |
| `GET /batches/:id/files/:idx/log` | client | | the file's output |
| `POST /batches/:id/stop` | client | | 204 |
| `DELETE /batches/:id` | client | | 204; stops the batch and removes everything it holds |

Log lines:

- `== file <done>/<total> <exit> <seconds>s <file>` as each file ends;
- `== exit <code>` once all files have ended (0), or when the batch was stopped (143).

The routes under `/v1/work/` belong to workers (`src/coordinator/server.js`).

## Develop

```bash
npm test
```

The tests use Node's test runner and a fake Docker. To try it for real, run the image on a machine with Docker.
