# slicc-kernel

![Sliccy, a felt ice-cream cone, connects two terminals through a waffle switchboard inside a browser tab.](https://raw.githubusercontent.com/ai-ecoverse/slicc-kernel/main/docs/hero.webp)

A Unix-like kernel for WebAssembly programs, running in a browser tab. It runs ordinary command-line software directly against the page's [Origin Private File System](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) (OPFS): GNU bash, coreutils, git, pnpm, Python, Rust and Zig programs, and Node-style JavaScript. It has processes, `fork` and `exec`, pipes, signals and job control, terminals, users and permissions, sockets and an HTTP(S) network stack.

It is the kernel that [seven](https://seven.sliccy.ai), [slicc-bios](https://github.com/ai-ecoverse/slicc-bios) and every slicc package run on, published on npm as `@ai-ecoverse/slicc-kernel`.

## Why it exists

SLICC's agents, and the people who work with them, need a real shell in the browser. That means tools that expect Unix (`bash`, `make`, `git`, `pnpm`, `python`) and files that survive a reload. The kernel gives Emscripten, WASI/WASIX and JavaScript programs one process table and one file system. So they pipe into each other, show up in `ps`, can be killed from the page, and see the files the page writes through the OPFS API.

OPFS stays the single source of truth. Nothing is preloaded into memory, and other writers, such as slicc-bios installing packages, need no index to stay in step with. Owners, modes and links, which OPFS can't store, live in a small IndexedDB database beside it.

## Install

```sh
npm install @ai-ecoverse/slicc-kernel
```

`dist/` is plain ES modules with no bare imports, so you can serve the files as they are, for example from OPFS through a service worker. Each entry (`.`, `./node`, `./cloudflare`, `./driver`, `./testing`, `./meta`) ships TypeScript declarations. `npm install github:ai-ecoverse/slicc-kernel#<sha>` installs an unreleased commit.

## Requirements

- **The page must be cross-origin isolated:** `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`), and a compatible `Cross-Origin-Resource-Policy` on the kernel's scripts. Processes block on `Atomics.wait` over a `SharedArrayBuffer`, so `createKernel` throws if `crossOriginIsolated` is false.
- **The kernel runs in a dedicated worker the page owns**, with one nested worker per process. A `SharedWorker` can't host it, because Chromium never isolates one.
- **The CSP must allow `eval` and `blob:` workers** (`worker-src 'self' blob:`): processes evaluate Emscripten glue with `new Function` and run from a pinned `blob:` copy of the process worker, so updating the package under a running kernel never mixes versions.
- **Programs are npm packages in OPFS**, under `/node_modules` by default (see [Commands](#commands)). [homescoop](https://github.com/ai-ecoverse/homescoop) builds them. HTTPS from programs also needs [`@ai-ecoverse/wasm-tls-engine`](https://www.npmjs.com/package/@ai-ecoverse/wasm-tls-engine) there.
- **The Node entry needs Node 26.12.1 or later.**

## Quick start

With [`@ai-ecoverse/wasm-bash`](https://www.npmjs.com/package/@ai-ecoverse/wasm-bash) and [`@ai-ecoverse/wasm-coreutils`](https://www.npmjs.com/package/@ai-ecoverse/wasm-coreutils) installed in OPFS under `/node_modules`:

```js
import { createKernel, fetchTransport } from './node_modules/@ai-ecoverse/slicc-kernel/dist/index.js';

const kernel = await createKernel({
  root: await navigator.storage.getDirectory(),
  network: { transport: fetchTransport() },
});

// Run a command and wait for it.
const { status, stdout, stderr } = await kernel.run(
  ['bash', '-c', 'echo hi > hello.txt; cat hello.txt'],
  { cwd: '/home' },
);

// Or open an interactive shell on a terminal.
const term = await kernel.openTerminal(['bash', '-i'], { cols: 100, rows: 30 });
term.onData = (bytes) => render(bytes);
term.write('ls -la\r');
```

`run` resolves with `{ status, signal, stdout, stderr }`: the exit status as on Linux (`128 + n` after signal `n`, `127` for a missing command, `126` for a file that is no program). `openTerminal` gives a terminal with line editing, `^C`/`^Z` and job control, which the [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum) element drives. `kernel.terminate()` stops everything.

## Using the kernel

### `createKernel` options

Every option is optional. The ones you are most likely to set:

| option | what it does |
| --- | --- |
| `root` | the `FileSystemDirectoryHandle` that becomes `/`; default the origin's OPFS root |
| `modules` | where installed packages are scanned for commands; default `/node_modules` |
| `commands` | `{ append: [dirs] }`: more `node_modules` directories, scanned after all others so they never shadow a command |
| `env` | environment added to every run |
| `network` | `{ transport, uplink, doh }`: how programs reach the outside world (see [Network](#network)) |
| `users` | `'enforce'` (default), `'report'` or `'off'`: whether file owners and modes are checked and `sudo` elevates (see [Users and permissions](#users-and-permissions)) |
| `approve` | decides `sudo` requests that need a person's approval; without it, they are denied |
| `onDenial` | called for every permission check that fails |
| `protect` | `{ paths, writers? }`: directories no process may change, root included |
| `holdFiles` | `true`: on Chrome, hold the files programs have open for writing so pages and service workers can't replace them without `requestRelease` (see [Holding the files programs write](#holding-the-files-programs-write-chrome)); default off |
| `hostname`, `timeZone` | the node name (default `slicc`) and IANA time zone (default the browser's) |
| `dmi` | firmware and product strings for [`/sys/class/dmi/id`](#sys), such as `{ bios_vendor, bios_version, bios_date, bios_release, sys_vendor, product_name }` |
| `hostfs`, `onMountPending` | hooks for host folders and user-picked folders (see [Mounts](#mounts)) |
| `sealed`, `clipboard`, `requests`, `devices` | the page's side of [`/dev/sealed`](#devsealed), [`/dev/clipboard`](#devclipboard), [`/dev/embedder`](#devembedder) and serial ports |
| `cdp`, `facades` | a browser for programs to drive, and loopback ports the page serves (see [Network](#network)) |

### `run` and `openTerminal` options

| option | |
| --- | --- |
| `cwd` | working directory, default `/`; created if missing, unless `cwdMissing: 'error'`. In `/proc`, `/sys` and `/dev` only folders that are there can be used |
| `user` | the user to run as, by name or uid; default `root` |
| `env` | extra environment, on top of the user's `HOME`, `USER`, `SHELL` (from `/etc/passwd`), `PATH`, `TZ` and `PWD`. A WASI program that imports no `getcwd`, so can't ask for its folder, gets it in `PWD`: the value it was given if that leads there, otherwise the real path |
| `tag` | a label the kernel keeps with the process and everything it starts, so the embedder can tell which agent asked |
| `stdin` | a string or bytes (`run` only); without it stdin is `/dev/null` |
| `onStdout`, `onStderr` | called with output as it arrives (`run` only) |
| `cols`, `rows`, `onData` | terminal size and raw output listener (`openTerminal` only) |

A `Terminal` has `pid`, `write(data)`, `resize(cols, rows)`, `signal(name)`, `close()` (a hangup), and the promises `exited` and `ended`.

### Other tabs and workers

`kernel.connect({ user, tag, sudo, spawn, network, readonly, folders }?)` makes a `MessagePort` for another client of the same kernel. Hand it to a worker, or through a `SharedWorker` to another tab. `attachKernel(port)` turns it into a client:

```js
import { attachKernel } from '@ai-ecoverse/slicc-kernel';

const client = await attachKernel(port);
const { status, stdout } = await client.run(['ls', '-la'], { cwd: '/home' });
await client.fs.writeFile('/tmp/note.txt', 'hello');
```

All clients share one process table, so a terminal on the page can `ps` and `kill` what a worker started. A client has `spawn`, `run`, `openTerminal`, `ps`, `kill`, `fs` (with `watch`), `fetch`, `trace`, mounts and `close`. A port made with `user` is bound to that user; without it, the client is root.

Five more options keep rights from a connection. They hold for every process it starts, also after it closes, and other connections of the same user keep theirs:

| option | |
| --- | --- |
| `sudo: false` | `sudo` is refused, whatever the policy says and without asking `approve`, and so is installing a crontab |
| `spawn: false` | the client can't start programs (`run`, `spawn`, `openTerminal`, `sudoRun`); files still work |
| `network: false` | programs get no network: no TCP or UDP, no Unix sockets (abstract ones included), no loopback, proxy, facades, name lookups beyond `/etc/hosts`, `fetch` or WebSocket, and no `mount`. An unnamed `socketpair` still works, as a pipe does. The client's `dial`, `fetch` and mounts are refused too, and so is installing a crontab |
| `readonly: true` | the client can only read and watch files. `readFile` takes regular files on the root and on `tmpfs`; on any other mount it fails with `ENOTSUP`, while `stat`, `lstat` and `realpath` work there too. A link on the root into such a mount changes nothing: `readFile` still fails with `ENOTSUP`. In a directory the user can't search, all four fail with `EACCES`, which comes before `ENOTSUP` |
| `folders: [paths]` | the client and its programs find only what is in these folders (see [A connection limited to folders](#a-connection-limited-to-folders)) |

A kernel says which of them it enforces: `kernel.supports('connect-sudo-false')`, `'connect-spawn-false'`, `'connect-network-false'`, `'connect-readonly'` and `'connect-folders'`. With an option its worker doesn't enforce, `connect` fails with `ENOSYS`. A kernel from before these options has no `supports` and ignores them, so check first if you rely on one.

They aren't a boundary between a user's own programs. The connection still acts as its user, so unless it's read-only it can change that user's files, such as `~/.bashrc`, and with `sudo: false` its programs can drive the user's other running programs, such as a `screen` session. A root connection can change the `sudo` policy itself. For a real boundary, use a separate user without `sudo` rights.

In a page, `network: false` also needs a declaration from the code that makes the kernel. Serve `kernel-worker.js`, `process-worker.js` and `driver-worker.js` with the `Content-Security-Policy` in `WORKER_POLICY`, or a tighter one, and pass the policy you serve for each to `createKernel({ workerPolicy: { kernel, process, driver } })`. The page then reads the process and driver scripts and hands them to the kernel worker, which requests nothing itself. Do both: with the policy but no declaration, the kernel worker can't read them. A policy that allows more than `WORKER_POLICY`, such as the page's own origin for scripts or connections, is too wide. If one is missing or too wide, `kernel.supports('connect-network-false')` is false and `connect` rejects with `NetworkPolicyError` and makes no port. The kernel checks the declaration, not what the browser applies. Node and Cloudflare don't need it, and the Node entry is for tests, not a browser sandbox. The page's own hooks, such as `requests` and `sealed`, still answer these programs: a hook that uses the network decides by its caller.

#### A connection limited to folders

```js
if (!kernel.supports('connect-folders')) throw new Error('this kernel cannot limit a connection');
const port = await kernel.connect({
  user: 'cone',
  folders: ['/srv/project', '/tmp', '/usr', '/bin', '/etc', '/node_modules'],
});
```

- **Everything else is missing.** Outside the list a name fails with `ENOENT`, as if it weren't there. The check comes after links are resolved, so a link that leads off the list finds nothing, and neither does a link that is itself off the list.
- **Modes still apply.** The list gives no rights. In its folders the user can do what owners and modes allow.
- **Listings** show only names on the list, and the directories above them. Those can be entered and listed, but not changed. The mount list and watches are cut the same way.
- **Programs keep the list:** every child, whatever kind of program it is, what `sudo` runs, and what is still running after the connection closes. A `sudo` request carries it as `folders`, so `sudoRun` keeps it too.
- **A program runs only if its package is on the list**, and a shell looks for it in `/usr/bin`. Many programs also expect `/tmp` and `/etc`.
- **Nothing is left behind.** `crontab`, `mount` and `umount`, and the client's `mount`, `umount`, `serveCdp` and `serveFacade` are refused and start nothing. `/etc/crontab`, `/var/spool/cron` and `/etc/fstab` can't be changed even when they are on the list.
- **The list never changes** while the connection exists. Give each folder by its own path, not through a link: a link isn't followed to find a folder. A folder that doesn't exist yet can be listed. With `[]` the connection finds nothing.
- **`/dev`, `/proc` and `/sys` stay**, because the kernel makes them. Links in `/proc` that lead off the list don't work, and `/dev/shm` is a folder like any other. A process of the same user outside the connection still shows in `ps`, with its arguments.

With `kernel.supports('connect-folders-checked')` the kernel checks the list, and owner and mode, on the file or folder that it has opened, so you needn't check paths yourself before you hand them to the kernel. That is about the kernel's own files, not about a mount with `followsLinks` or `checksByName` in `kernel.mounts()`, and it takes a kernel with this answer in every tab that shares the root. If a tab ends in the middle of a rename, the browser can still move the file a moment later. The kernel that finds the rename looks for the file for 250 ms, and once more after 5 seconds. If the file comes between these two looks, it has the owner and mode of the file it replaced until the second one, and if it comes after both, it keeps them. It is false in a browser that can replace a file while the kernel has it open. The kernel tries that once at the start. `kernel.supports('connect-folders-renames')` is true under the same conditions. With it, a host can also rely on two more things: a renamed file keeps its owner and mode when the tab that renames it ends, within the times given here, and a new file has the mode its program asks for from the start, whatever kind of program makes it.

It limits files only. A program can still reach the user's other programs over the network and abstract sockets, or signal them, so add `network: false` and use a user of its own if that matters. It needs `users: 'enforce'`; in the other modes `supports` is false and `connect` fails with `ENOSYS`.

### Headless in Node, for tests

`@ai-ecoverse/slicc-kernel/node` runs the same kernel in Node 26.12.1 or later, without a browser, so packages built for SLICC can test against it. It's a testing entry, not a supported runtime: there's no OPFS, and JS programs get the same guard as in the page but no sandbox.

```js
import { createNodeKernel, nodeTransport } from '@ai-ecoverse/slicc-kernel/node';

const kernel = await createNodeKernel({ network: { transport: nodeTransport() } });
await kernel.writeFile('/node_modules/@ai-ecoverse/wasm-bash/package.json', manifest);
const { status, stdout } = await kernel.run(['bash', '-c', 'echo hi'], { cwd: '/home' });
kernel.terminate();
```

`createNodeKernel` takes the options of `createKernel` (except `metadata`). The root is in memory, processes run on `worker_threads`, and `writeFile`, `readFile` and `chmod` put files in place and read results.

A killed program counts as ended once its worker has stopped. If Node can't stop the worker within about 8 seconds, the program counts as ended anyway, and the warning `SLICC_WORKER_STAYS` names it.

`nodeTransport()` is Node's `fetch`. By default it refuses the host itself: loopback, `localhost`, link-local and cloud metadata addresses, also when a public name resolves to one. `nodeTransport({ hostLoopback: true })` allows the host's loopback except DevTools ports 9222–9229, and `hostLoopback: [8080]` allows exactly the ports listed.

### In a Cloudflare Durable Object

`@ai-ecoverse/slicc-kernel/cloudflare` runs the kernel inside a Durable Object, with each program in a Dynamic Worker and the file system in the object's SQLite storage. It's experimental: the API can change.

```js
import { DurableObject } from 'cloudflare:workers';
import { createCloudflareKernel } from '@ai-ecoverse/slicc-kernel/cloudflare';

export class Kernel extends DurableObject {
  kernel() {
    const { storage } = this.ctx;
    this.booting ??= createCloudflareKernel({
      loader: this.env.LOADER,
      sql: storage.sql,
      sqlite: { transaction: (fn) => storage.transactionSync(fn) },
    });
    return this.booting;
  }
  async fetch() {
    const kernel = await this.kernel();
    return Response.json(await kernel.run(['bash', '-c', 'ls / | head -3'], { cwd: '/root' }));
  }
}
```

The Worker needs a Worker Loader binding and a SQLite-backed Durable Object class. [`examples/cloudflare`](examples/cloudflare) bundles bash and coreutils. [`examples/cloudflare-computer`](examples/cloudflare-computer) uses the kernel as a Cloudflare Computer backend, with a Workspace mounted at `/workspace`. The limits:

- **No JS programs and no `dlopen`**, nor anything else that compiles wasm at run time.
- **Threads take turns**, so they never make a program faster. An Emscripten program built with `-pthread` runs on one thread, and its `pthread_create` fails.
- **Program size and memory:** a Dynamic Worker's code must be under 64 MiB, and it has 128 MB of memory, so a program whose wasm memory starts larger can't run.
- **CPU and signals:** a process that computes for 30 s without a system call is ended by Cloudflare, and a signal, `SIGKILL` included, takes effect only at its next system call, or inside its loops with `loopSignals`.
- **HTTPS** needs the TLS engine passed in as `network.tlsEngine`, because Workers can't compile it at run time.

`createNodeKernel({ blocking: 'async', emscripten: 'kernel' })` runs the same runtime on Node, for tests.

This runtime brings its own version of the functions an Emscripten program imports, instead of running the program's glue. `@ai-ecoverse/slicc-kernel/emscripten-imports.json` lists them. A program that imports a function outside the list doesn't start, and one listed under `unsupported` is there but always fails.

## Commands

Commands come from installed packages in npm's `node_modules` layout. A package names its commands in a `slicc` block in `package.json`:

```json
{ "slicc": { "abi": "emscripten", "commands": { "bash": { "glue": "bin/bash", "wasm": "bin/bash.wasm" } } } }
{ "slicc": { "abi": "wasi", "commands": { "rg": { "wasm": "bin/rg.wasm" }, "rustc": { "script": "bin/rustc" } } } }
{ "slicc": { "commands": { "jstool": { "abi": "js", "module": "dist/jstool.mjs" } } } }
```

- **Emscripten programs** name their glue and module. **WASI preview1 and WASIX programs** (Zig, Rust, Go, C on wasi-libc or wasix-libc) name only their module. A command can also be a `#!` script, which its interpreter runs as `execve` would. After `#!/usr/bin/env`, a name is looked up on `PATH`, among commands and files. If that is a script without `#!`, `/bin/sh` runs it.
- **Working directory of WASI preview1 programs:** a program that can't ask for its folder gets it in `PWD`, also when `env -C` or `make -C` started it there. In a removed folder `PWD` is `/proc/self/cwd`. A program on wasi-libc, such as one built with Rust's std, gets `PWD` too, but its own `getcwd()` starts at `/`. Started below `/`, it can report success and create in the wrong place: an absolute path whose top-level name doesn't exist, such as `/new`, lands under the working directory, and a relative path that starts with a top-level name, such as `tmp/x`, lands under `/tmp`. The `preopenRoot` entry flag and taking the directory from `PWD` don't fix both, alone or together. If the job can run from `/`, start it there and pass absolute paths.
- **JS programs** are one self-contained ES module. Its default export is called with a context (`argv`, `env`, `cwd`, stdio streams, `open`, `fs`, `spawn`, `fetch` and more) and returns the exit status. Each run is a real process in its own worker: it has a pid, takes part in pipes and job control, and `^C` reaches it. [slicc-jsh](https://github.com/ai-ecoverse/slicc-jsh) runs Node programs on this ABI.
- **Entries** may set `argv0`, `args` and `env`, and `variants` that pick another build by environment.
- **Signals in busy loops:** a WASI or WASIX program gets a caught signal at its next system call, and also inside a loop that makes none when its entry sets `"loopSignals": true` or the kernel is created with `loopSignals: true`, which slows perl and python by up to about 4% and tight C loops by up to about 20%.
- **Where they show up:** every command is in `/usr/bin`, and `PATH` is `$PNPM_HOME/bin:/usr/local/bin:/usr/bin:/bin`. A user's own global packages (`pnpm add -g`) are that user's commands only.

**The kernel's own commands** are `sudo`, `visudo`, `crontab` and `sealed`, in `/usr/bin`. A package's command of the same name never wins over them. **Cron** needs no daemon: the kernel runs `/etc/crontab` and the tables `crontab -e` edits, in the kernel's time zone, folds runs missed while the tab was closed into one, and never runs a due job twice.

## Network

Programs talk to each other over sockets on the kernel's own loopback network (`AF_INET` on `127.x`, `AF_UNIX`, and UDP for WASIX programs). They reach the outside world only through a **transport** the page passes in:

```js
const kernel = await createKernel({ network: { transport: fetchTransport() } });
await kernel.run(['curl', '-sS', 'https://registry.npmjs.org/@ai-ecoverse/wasm-bash/latest']);
```

- **The proxy:** programs start with `http_proxy` and `https_proxy` set to the kernel's proxy on `127.0.0.1:3128`, which ends TLS with a certificate from the kernel's own CA and hands each request to the transport, as JS programs' `fetch` does.
- **Transports:** `fetchTransport()` is the page's `fetch`, bound by CORS, and `nodeTransport()` is Node's. An embedder with a way around CORS, such as slicc-extension or a linked slicc-cli, passes its own. Without one, every request gets `502`.
- **Redirects in JS programs' `fetch`:** `redirect: 'error'` stops at the first host, so a key in a header doesn't reach the next one. `redirect: 'manual'` works where the transport shows the redirect, as `nodeTransport()` does. With the page's own `fetch` it fails with `ENOTSUP` and nothing is sent, because a page only gets an opaque answer to it, without the status or `Location`.
- **The host machine** is `host.slicc.internal`, as `host.docker.internal` is in Docker. `localhost` stays the kernel's own loopback.
- **DNS:** the kernel answers names itself on `127.0.0.53`, from `/etc/hosts`, its own names and the uplink. Other names go to the uplink's nameserver or a DNS-over-HTTPS forwarder (`network.doh`) when there is one; otherwise they fail and nothing leaves the kernel. Programs share lookups and cached answers, so one `uplink.resolve` can stand for several processes or none, and it isn't told who asked.
- **Uplink:** `network.uplink` gives the kernel a page-owned way into another network, such as a tailnet. It supplies names, routes and raw TCP (and optionally UDP), so programs can speak any protocol to hosts it routes.
- **Who is asking:** `transport.fetch`, `transport.websocket`, `uplink.dial` and `uplink.udp` get the calling process as their last argument: pid, user, groups and tags, which a program can't forge. For UDP that is the process whose send opens the flow. A call from a process the kernel can't identify fails with `ESRCH` before the hook is asked. With `via: 'proxy'` it is the process that connected to the proxy, which isn't always the one that sent the request. It is missing only for the kernel's own DNS lookups and a client's own requests.

### Browser automation (CDP)

Programs drive a browser with the Chrome DevTools Protocol at `SLICC_CDP_URL` (`ws://127.0.0.1:9222/devtools/browser/<id>`), whichever host actually has the browser: slicc-extension's `chrome.debugger`, a linked slicc-cli, or a test harness. The kernel relays and never launches a browser. The host supplies it as the `cdp` hook, or an attached client offers one with `client.serveCdp`. [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp) is the client programs use.

### Page facades

A facade is a loopback port that only programs in the kernel can reach, and whose connections the embedder serves as a plain byte stream (`createKernel({ facades: { link: { port, hook } } })`). With each connection the hook gets the connecting program's identity, which the program can't forge: pid, user, groups and tag. slicc's link layer is the first user.

## Filesystem

`/` is the OPFS root. Files are shared by every process and visible through the OPFS API as soon as the process that wrote them has closed them. `createKernel` creates `/tmp` and `/home`. The kernel provides `/dev`, `/proc` and `/sys` itself. Two tabs on the same origin can run kernels on the same root: they see each other's changes, share `fcntl` and `flock` locks, and agree on renames.

Renaming a file or a folder waits for a read, a write or a copy of that file, or of a file in that folder, that has already begun in the same tab. Linux would let the rename through at once. A look can answer `ENOENT` while a parent is renamed over and over. One rename doesn't cause that, but starting a program by a relative name can still fail then. With `users: 'enforce'`, changes to the same names in one tab also take turns, so that each acts on the file whose rights it checked.

File names, arguments and environment variables are bytes, as on Linux, so a name doesn't have to be UTF-8: `tar` and `unzip` unpack an old archive with Latin-1 names, and `ls`, Python and `/proc` show the same bytes. OPFS, JS programs, the page and clients have text instead. There, each byte that isn't UTF-8 is one character from U+10F780 to U+10F7FF: byte `e9` is U+10F7E9. Pass such a name back as you got it from `readdir`, and you get the same file. To show it to people, replace those characters. A name in which they would spell valid UTF-8 isn't the name of any file and gets `EILSEQ`. In an argument or a variable, such characters arrive as the ones they spell. File systems outside the kernel, such as `hostfs` and folders the user picked, only take names that are UTF-8; for any other name a program gets `EILSEQ` ("Illegal byte sequence").

When the browser has no space left for the origin, the write, `truncate` or new file that needs more fails with `ENOSPC`, for every kind of program, and the file keeps exactly the bytes whose writes succeeded. The same goes for a new file, folder, FIFO or socket whose owner and mode can't be stored: the call fails, and nothing is left of it, unless another program or tab has opened, written or changed it in that moment. A WASIX program, such as Python, sets the mode of a new file with a second call, and its C library doesn't pass on that error. Such a file is closed to others, a write into it, `fsync` or `close` fails with `ENOSPC` until its mode can be stored, and it is removed when the program closes it or ends without that. If the tab ends just then, an empty file with the default mode stays. If a tab crashes in the middle of a write, the file can keep part of it, but never zeros nobody wrote. The first bytes an open file grows by go straight to OPFS. After that, up to 2 MiB per open file can wait in memory, and only if Chrome has just granted 32 MiB to a trial file. That file exists for a moment at the top of OPFS, as `.slicc-room-` and a new random UUID each time, so it never takes the place of one of yours. Programs don't see it. If a tab crashes and leaves one, the next kernel removes it, as long as it is empty or 32 MiB. If the space goes before those bytes are stored, the next write, `fsync` or `close` fails with `ENOSPC`. `df` can show space that isn't there, because the quota Chrome reports to a page isn't the one it enforces.

In Node and in a Durable Object, an open file stays the file it opened: reads, writes and appends through the descriptor follow it when it or its directory is renamed, and never reach a file that later takes its name. Once that file is gone (removed through the root around the kernel, replaced, or moved by another kernel that had to copy it), they fail with `ESTALE`, and so do `fsync` and `close` for unwritten bytes, which a JS program keeps. In the browser a descriptor still follows its name, because OPFS can't tell a file from the one that replaced it. If another tab writes a whole new file while a program reads, the program gets all of the new file, or `ESTALE` if it has already read a part of the old one; reading from the start again gives the new file. If the other tab changes the file in place, as `cp`, `>>` and SQLite do, the program goes on with the new length, as on Linux. A tab with an older kernel, or one that doesn't answer for half a second, counts as changing it in place.

In browsers built on WebKit (Safari, the SLICC app), `createWritable()` leaves a copy of each file outside the storage that a page can see, and nothing removes it ([WebKit bug 337393](https://bugs.webkit.org/show_bug.cgi?id=337393)). The kernel doesn't use it on its root there. It writes a new file of up to 64 KiB in one go under its name, and any other whole file under a hidden name in `/.slicc-unlinked` that then takes the place of the old one. If a tab crashes, a file is the old one, the new one, or empty if it was new. The next kernel removes hidden files that a crash left. Writes, renames and removals of one file take turns, also between tabs. A page or a tab with an older kernel doesn't wait for its turn: a file that it removes or renames at the wrong moment can come back under its old name with the new content. The kernel recognises these browsers by access handles without a `mode`, and leaves Firefox out, which doesn't have the bug.

If the power goes in the middle of a write there, a new file of up to 64 KiB can be empty or incomplete. A hidden file is flushed before it takes its name, so the old or the new file should be there whole, but nobody has tested that. In Chrome the new bytes are also stored apart first and then take the name.

### Replacing files from the page

A page or service worker that replaces or removes a file in the kernel's tree (an installer, a restore) should ask the kernel tabs to let go of it first:

```js
import { requestRelease } from '@ai-ecoverse/slicc-kernel';

await requestRelease('/os/app.js', { reason: 'replace' }, async () => {
  const root = await navigator.storage.getDirectory();
  const file = await (await root.getDirectoryHandle('os')).getFileHandle('app.js');
  const w = await file.createWritable();
  await w.write(bytes);
  await w.close();
});
```

On WebKit this leaves a copy of the file too. There, let a worker write it: `createSyncAccessHandle()` leaves nothing behind, and only workers have it.

Every kernel tab on the root finishes the writes in flight to that path (a file, or a whole tree) and holds it: reads, writes and new opens there wait. Once every tab has answered, the request commits and your callback runs. When it settles, the descriptors that were open on the path answer `ESTALE` from then on instead of reaching the new bytes, and the path is free again. If the request fails instead, the tabs let go and their descriptors carry on as if nothing had happened. A tab holds a path it hasn't committed for at most two seconds. A committed path stays held until your callback settles or your page closes, which counts as a replace; a program that waits on it for more than two seconds gets `EBUSY`, never the old file. Pass the `metadata` name you gave `createKernel`, if any, or else the same `root` you gave it, when that isn't the OPFS top level (the kernel's tabs then use a name derived from that directory), an `AbortSignal` as `signal`, and `timeoutMs` (2000 by default). It rejects without calling you with a `DOMException`: `NoModificationAllowedError` when a tab refuses or runs a kernel too old to answer, `TimeoutError` when a tab doesn't answer in time, `AbortError` when the signal aborts. A tab that closes meanwhile isn't waited for, and a kernel tab that starts meanwhile, even while no other tab is open, makes its opens of the path wait until your callback has settled (or answer `EBUSY` after two seconds), so its programs never see your write in progress. That kernel still boots as usual. A page that writes without asking still races the kernel's descriptors.

### When WebKit cuts a page off its storage

In browsers built on WebKit (Safari, the SLICC app), a page's storage lives in a process of its own, and iOS sometimes ends it while the page runs. The kernel can't go on then: its files fail with errors, and a `MessagePort` made before, such as a client's, is dead without a word. A program that still runs may go on from a wrong answer: WebKit can say that a file was saved or removed when it wasn't, or show a file as empty. So stop the kernel first, wait until the storage answers, then reload the page:

```js
const root = await navigator.storage.getDirectory();
await root.getDirectoryHandle('alive', { create: true });
const LOST = ['UnknownError', 'InvalidStateError'];

async function check() {
  const error = await root.getDirectoryHandle('alive').then(() => null, (error) => error);
  if (!LOST.includes(error?.name)) return;
  kernel.terminate();
  for (;;) {
    try {
      const fresh = await navigator.storage.getDirectory();
      await fresh.getDirectoryHandle('alive', { create: true });
      return location.reload();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

function watch() {
  const opening = indexedDB.open('alive');
  opening.onsuccess = () => {
    opening.result.onclose = () => check().then(watch);
  };
}
watch();
document.addEventListener('visibilitychange', () => document.hidden || check());
```

The `close` event of a database comes a moment after the loss. The check on `visibilitychange` is for a page that was in the background, where iOS stops scripts. Keep `root` from the start of the page: only a handle from before the loss tells you of it, first with `UnknownError`, later also with `InvalidStateError`. An app should also stop after a second loss in a short time and ask the person, so that it doesn't reload for ever.

### Holding the files programs write (Chrome)

`createKernel({ holdFiles: true })` makes the kernel keep an OPFS access handle open on each file a program has open for writing, from its first writable open to its last close, so the program's writes reach the file it opened. If the handle can't be taken when the file is opened, for instance because a page has a writable open on it at that moment, that descriptor writes by name as without the option, and the next open of the file tries again. While the handle is open, Chrome refuses every page, service worker and other tab a direct `createWritable`, `removeEntry` or `move` of that file, or of a directory it is in, with `NoModificationAllowedError`, at once, and the file stays as it was. A page that replaces, removes or moves files in the kernel's tree therefore has to call `requestRelease` first. The hold ends when the program closes the file, and shortly after its tab closes. The kernel's own `mv`, `rm`, copies and writes keep working, from any tab.

WebKit browsers ignore it, because there a file can be replaced while a handle holds it. It only takes effect while every kernel tab on the root was started with `holdFiles`. When a tab without it starts, the others let go of the files they hold and behave as without the option, and files opened before that tab closes again aren't held again. A tab without the option that writes before the others have noticed it can still meet a hold, and a page or service worker with no kernel running in it isn't noticed at all. Files open only for reading aren't held, and directories can't be. Without `holdFiles`, Chrome behaves as before.

### Mounts

`kernel.mount({ type, source, target, options })` mounts a file system on an existing directory, for every process. `kernel.umount(target)` and `kernel.mounts()` do what you'd expect, and programs can also call `mount(2)` themselves unless `processMounts: false`. `processMounts` can also be a function that decides each such mount and unmount: it gets the request and, as `caller`, the process that asked (pid, user, groups and tags), which a program can't forge.

| type | what it is |
| --- | --- |
| `tmpfs` | memory, until unmounted; `/dev/shm` is one |
| `fsa` | a local folder the user picks with the File System Access API. It mounts at once as an empty drive, and the page's `onMountPending` shows an "insert a folder" prompt |
| `hostfs` | a folder a host exports over a `MessagePort` the page serves, such as a linked slicc-cli's `--mount` folder |
| package drivers | a package can declare its own file system type, run in a worker of its own |

A picked folder can be on a disk that ignores case, as a Mac's usually does. `Topic` and `topic` are one folder there. GNU `mv` can't change only the case of a name there, as on a Mac: `mv A.md a.md` and `mv -T Topic topic` say that both are the same file. Take two steps, `mv A.md x && mv x a.md`, or a program's own rename, such as Python's `os.rename`. For a file `git mv` works too. A rename that changes only the case of a folder takes two steps inside the kernel, by way of `.topic.<id>`. A folder that someone removes on the computer or in another tab is gone here within about two seconds.

A browser can't rename a folder on disk, so the kernel copies it and removes the old one. If the page goes away in the middle, the next mount of the same folder finishes the rename or undoes it. Until then calls on its names wait up to 10 seconds and then fail with `EBUSY`; the rest of the folder works. It looks at each file right before it removes it, and keeps one that changed meanwhile or has no copy. Then both folders stay: the console says so, and so does the mount's `leftRenames` in `kernel.mounts()`, with `from`, `to` and the paths that are `left`. The kernel remembers a rename for up to 30 days, next to the folders it keeps for `fsa` mounts, so with `media: false` a reload forgets it.

With `createKernel({ hostfs, hostfsOrigins: true })` the `hostfs` hook is also told who mounts a folder, as `origin`: a program, a client, the page or `/etc/fstab`. It can answer `{ refused: true }`, and then the folder isn't mounted and the kernel stops trying; a line of `/etc/fstab` is tried again at the next boot. The kernel keeps each origin in its own database, so a page that restores its folders gives back what `kernel.mounts()` listed:

```js
const { token, type, source, target, options } = saved;
await kernel.mount({ type, source, target, options }, { token });
```

The kernel mounts it only if all of them are as listed. An unmount ends the token, and so does mounting the folder anew with `{ origin: 'page' }`. A hook that fails, for example because the host is offline, doesn't: the folder is mounted without its files, and the kernel keeps trying. A folder the person picks now is mounted with `{ origin: 'page' }`. One remembered from before there were tokens is tried with `{ origin: 'unknown' }`: that only asks the hook and mounts nothing, a refusal is remembered, and after a yes the page mounts it with `{ origin: 'page' }`. Only the page sees tokens and origins, not clients or programs.

With the option `noother`, everything on a mount is closed to the kernel's users who are neither its owner nor in its group, whatever modes the host gives its files. It hides the permission bits for others. On the host a `chmod` there sets the bits for the owner and the group, and leaves others only those they already had that the group has too. So `chmod 600` and `mkdir -m 700` make something private on the computer as well, while `chmod 640` leaves a file readable for others if it was. The same goes for a file or folder created with nothing for the group, for example under `umask 077`; any other gets the mode it would get without the option. `kernel.supports('mount-noother')` says whether a kernel has the option; an older one ignores it.

At boot the kernel mounts what `/etc/fstab` lists, in the usual format:

```
none           /mnt/scratch  tmpfs   maxfile=1G   0 0
fsa:<id>       /mnt/folder   fsa     rw           0 0
project        /mnt/project  hostfs  ro           0 0
```

Renaming a mount point, or a directory that contains one, fails with `EBUSY`: unmount, rename, then mount again.

A program that closes a file in a picked folder, or calls `fsync`, waits until the file is saved and gets the error if that fails, such as `ENOSPC`; `echo new > file` in a shell only shows it on stderr. Until then the file on the computer stays as it was, even if the program opened it to write it anew. A save that fails changes nothing. Reading a half-written file from another program saves what is there so far. If a program ends with the file open, only the console says that a save failed. Ctrl-C ends the waiting, and the save goes on. Package drivers that declare `sessions` work the same way.

A driver has 30 seconds to answer a call. After that the kernel gives up on it, and the whole mount fails until it is mounted again. A picked folder comes back by itself, as soon as the browser is done with everything the kernel gave up on. If the same folder, or one inside it, is mounted again by hand before that, its calls wait for the same, as far as the browser can tell that it is the same. If a file missed a write meanwhile, the next `fsync` or `close` gives `EIO`, and nothing of it is saved. Time in which the computer sleeps, the app is in the background or the browser has frozen the tab doesn't count, here and for a linked folder. Two things in a picked folder can take longer and don't fail the mount: renaming a folder, as long as the copy the browser needs for it moves on, and saving a change to a big file, which gets another second for every 4 MB. The `rename`, `write`, `release` and `setattr` of a package driver get a function as their last argument, and can call it while they are still at work.

A program that reads a file or a folder can get `EIO` if no answer comes for 25 seconds. The same time doesn't count here. A call that changes something waits as long as it takes.

A driver whose code changes its own mount through the kernel while it answers a call waits for that call. After 15 seconds the change fails with `EBUSY`, so the call can end and the mount stays up.

With `users: 'enforce'`, or for a connection with `folders`, the kernel looks up every link in a path itself before it acts. A `hostfs` host or a package driver that declares `nofollow` is then asked to act on exactly that path: a host gets `nofollow: true` with the call, a driver has a second set of handlers for it, as `nofollow`, for all calls that take a path. If a name on the way is a link by then, it answers `ELOOP` and changes nothing, and the kernel looks again. slicc-cli does this from v1.100.0 on, except on Windows. A driver that never follows links declares `nofollow: 'always'`. Any other mount has `followsLinks: true` in `kernel.mounts()`: a folder that becomes a link at that moment is followed there. A picked folder has it only below Chrome 161, or if the browser can't be told. From 161 on Chrome checks every name before it acts, so a link that is made on the computer in that instant can still be followed.

A mount has `checksByName: true` in `kernel.mounts()` if the kernel checks owner and mode there by name, before it asks for the path. `tmpfs`, which the kernel keeps itself, and picked folders, whose files all have the same owner and mode, don't have it. Neither does a `hostfs` folder whose host declares `nofollow`, `checkedPaths` and `setattrByHandle`, as slicc-cli does from v1.101.0 on, except on Windows. The kernel then sends the key of the folder that it has checked with each call (`parent`, or `fromParent` and `toParent` with a rename, and `directory` with a list), and the host answers `ESTALE` if another folder is there by now. It checks owner and mode of a file that the host has opened before it reads, writes or empties it.

`fallocate` on a mounted folder fails with `ENOTSUP`, unless the file is already long enough. Only `tmpfs`, and package drivers that declare the `growth` capability, can grow a file safely while others write to it.

On a `hostfs` folder owned by another user, as seven mounts a linked folder for the cone, root can make directories and files below the top level only when the host binds each create to the directory it checked (`checkedMkdir` and `checkedCreate` in its grant). A host without them keeps the stricter rule: every directory above the new entry must be root's or the caller's.

A program that changes the mode of a directory it has open, as `fchmod` does, changes that directory and never another one that took its name since. That includes the working directory and the others that a WASI program starts with. On a mount this needs a driver, or a `hostfs` host, that declares `checkedChmod`: it gets the directory's identity with the `setattr` (`directoryId` for a driver, the `directoryKey` as `directory` for a host) and answers `ESTALE` if the path names another directory. If such a mount gives a directory no identity, the change can fail with `ENOTSUP`. A driver or host without `checkedChmod` gets the change by path after the kernel's own check, so there a directory that takes the name at that moment can still be changed. `tmpfs` always supports it.

`fstat` of an open directory describes that directory as well, not another one that took its name since. It is `ENOENT` if the directory is no longer where the kernel knows it. A driver that gives its directories neither an inode nor a `directoryKey` with `checkedChmod` can't tell two of them apart, so there `fstat` describes what has the name. Where a directory has an inode, that decides. A `directoryKey` alone decides until the folder is granted again. So `fstat` can take a directory that was made again with the same inode for the old one, and so can `fchmod` if the folder was granted again in between.

In three more cases the kernel can't tell that another directory took the name, and that stays so. `fstat` then describes the new directory, and `fchmod` can change it:

- **A page or service worker replaces a directory through Chrome's own storage** (`navigator.storage`). The browser gives a directory no identity that the kernel could compare, and none can be held open.
- **Something writes to a SQLite root without the kernel.** To notice that, every lookup of a path would have to read more rows.
- **A driver or host gives its directories neither an inode nor a `directoryKey`.** If it declares `checkedChmod`, `fchmod` is `ENOTSUP` there and changes nothing.

A file or folder created in a `hostfs` folder gets the mode its program asked for on the computer too, less the program's umask. The kernel sends the `mode` with the `open` or `mkdir` that creates it, and sets it with `setattr` if the host gave it another. A host that answers a `mkdir` with the folder's `attr`, as it does an `open`, saves the kernel a `stat`. Where the computer keeps no such modes, the file or folder has the one it was given.

A driver or host that declares `checkedChmod` promises two things about the `directoryKey` it gives a directory. The key stays the same as long as the directory exists, whatever its name and times are set to. A directory made later never gets it while the grant lasts. So on a Mac or Windows the key must not contain the creation time: macOS moves it back when a program sets an older time, and on Windows a program can set it. An inode number alone isn't enough either, because the next directory can get it again. If the key changes, `fchmod` on a directory opened before fails with `ENOENT`.

slicc-cli keeps both promises since v1.100.1, with one exception: a directory on another filesystem inside the linked folder, such as an exFAT drive mounted in it. Where that filesystem has no lasting identity for its directories, the key is only the device and the inode, on Linux also the creation time if there is one. There `fchmod` can take a directory made later with the same inode for the one that was opened.

To write a read-only file in a `hostfs` folder, the kernel lets its owner write it for that time and then gives it back the mode it had. That also holds if a program renames the file or its folder in that time. A `chmod` in that time wins, whether a program makes it or someone on the computer. One change can't be told from the kernel's own: if someone on the computer only adds the write permission for the owner, as `chmod u+w` does, it is taken away again when the write ends. If the kernel's tab ends during the write, the file stays writable for its owner.

## Users and permissions

Every process has Linux credentials, and with `users: 'enforce'` (the default) files have owners and modes that the kernel checks for every kind of program. `/etc/passwd` and `/etc/group` are real files with `root`, `nobody` and a few standard groups. Add users from the page:

```js
await kernel.users.add({ name: 'cone', groups: ['sudo'] });
await kernel.run(['bash', '-lc', 'id; touch ~/x'], { user: 'cone' });
```

`kernel.users.remove(name, { keepHome }?)` ends the user:

- Every program of the user stops, in every kernel tab on the root, before the promise resolves. That includes what it started with `sudo`. Unwritten output of a killed program can be lost, as with `kill -9`.
- Its crontab is deleted.
- Its uid is never given to a later user. The kernel lists removed uids in `/etc/removed-uids`, so keep that file. No program can start as, or switch to, a removed uid.

Its home goes too if it is directly under `/home`, unless you pass `keepHome`. A home anywhere else stays. If the programs don't stop within 15 seconds, or a tab on the root runs a kernel too old to stop them, `remove` fails with `EBUSY` and the user stays, though its programs may have been stopped. A program the page started with `sudoRun` for the user, running as another user, isn't stopped. A uid removed by an older kernel isn't in the list, so a later user can still get it. A kernel that does all this answers `true` to `kernel.supports('users-remove')`. An older one doesn't, and only removes the account and the home.

`kernel.users.setQuota(name, bytes)` gives a user a byte ceiling, and `null` takes it away. `kernel.users.quota(name)` answers `{ limit, used }`, or `undefined` without one:

```js
if (kernel.supports('user-quota')) await kernel.users.setQuota('cone', 500 * 1024 * 1024);
```

- A write that would take the user's files past the ceiling fails with `EDQUOT` and changes nothing in the file, from any program and in every kernel tab on the root. `ENOSPC` still means the disk is full. Deleting or shortening a file gives the space back, and a user already over a new ceiling can still do that, and overwrite in place.
- It counts the contents of the files the user owns in the kernel's root, whoever writes them, so `chown` to the user can fail with `EDQUOT` too. What the user makes as root with `sudo` belongs to root and doesn't count. Names, directories and links don't count, and neither does anything on a mount, such as a folder on the computer.
- `tmpfs` and `/dev/shm` don't count either, so a user with a ceiling can still fill them, and they take the page's memory.
- Only the page can set it. It is kept outside the file system, so no program can change it, root included. It stays for later boots, until `users.remove` ends the user.
- Users without a ceiling aren't counted, and their writes take no extra lock. For a user with one, each write that makes a file longer costs a transaction in the metadata store.

When root gives the user a file (`chown`) that another program is still writing to, a write already running at that moment can pass the ceiling by at most that write's own size. After that, no write that needs more space succeeds until the user is below the ceiling again. A program that had a file open before the ceiling was set can hear of `EDQUOT` from `fsync` or `close` instead of `write`.

`setQuota` counts the user's files first. It fails with `EBUSY` and changes nothing while a tab on the root runs a kernel that doesn't enforce ceilings: an older one, or one with `users: 'off'`. If such a tab opens later, its own writes aren't refused. They still count, so the user's next write in a newer tab is. Files that a page writes into OPFS itself count from the next boot, or once it calls `postFsNotice`.

When a tab goes away in the middle of moving a directory with files of the user's, counting them waits until another tab has finished the move. A write that needs a new count waits too, and so do `setQuota` and `quota()`. If the move isn't finished within about 15 seconds, they fail with `EBUSY` and change nothing. Deleting files, and writes that don't need a new count, go on meanwhile.

`kernel.supports('user-quota')` is true only when the kernel enforces ceilings, so not with `users: 'off'`, and an older kernel answers `false` or has no `supports`.

`kernel.users.setNproc(name, programs)` gives a user a ceiling on how many of its programs run at the same time, and `null` takes it away. `kernel.users.nproc(name)` answers `{ limit, used }`, or `undefined` without one:

```js
if (kernel.supports('user-nproc')) await kernel.users.setNproc('cone', 64);
```

- At the ceiling every further start fails with `EAGAIN`: a program's `fork`, `posix_spawn` or spawn, and also `run` or `openTerminal` from the page. An `exec` replaces a program and starts none, so it still works.
- It counts the programs that run as the user, in every kernel tab on the root. What the user runs with `sudo` runs as root, so it doesn't count, but `sudo` itself does while it waits. When a program of root switches to the user it counts from then on. If that is past the ceiling, it goes on but can't `exec`, as on Linux.
- Threads don't count, and neither does a program that has ended and that its parent hasn't waited for yet.
- Only the page can set it, for the same users as a byte ceiling. It is kept outside the file system, and `ulimit -u` doesn't change it, so no program can raise it, root included. It stays for later boots, until `users.remove` ends the user.
- Users without a ceiling aren't counted, and their programs start without an extra lock.

`setNproc` counts what already runs, and a ceiling below that ends no program. It fails with `EBUSY` and changes nothing while a tab on the root runs a kernel that doesn't count programs: an older one, or one with `users: 'off'`. If such a tab opens later, its programs are neither counted nor refused.

`kernel.supports('user-nproc')` is true only when the kernel enforces this ceiling, so not with `users: 'off'`.

A new user gets the next free uid from 1000 up, a private group and a home under `/home`, or at `home`. The home belongs to the user from the moment it exists, with the mode you pass as `homeMode` (by default `0700`, or `2750` with a `homeGroup`):

```js
await kernel.users.add({ name: 'cone', home: '/srv/homes/cone', homeMode: 0o750 });
```

- Folders above it that are missing are made as root's with mode `0755`. Those that are there stay as they are.
- A folder outside `/home` that is already there stays as it is, unless you pass `homeMode` or `homeGroup`. Then the user gets the folder, but not what is in it. That also works for a user who already exists, whose home an older kernel made as root's. A folder behind a symlink is never given away.
- `users.add` never gives a user `/`, `/home`, `/etc`, `/usr`, `/bin`, `/lib`, `/root`, `/tmp`, `/var`, `/proc`, `/dev` or `/sys`. Folders below these, such as `/var/homes/cone`, can be given.
- It never gives a user another account's home, or a folder with another account's home in it, also under `/home`. The account is made all the same. The folder stays as it is, or is made as root's if it is missing. A user who already owns such a folder keeps it, and `homeMode` still changes its mode.
- A mount that keeps no owners, such as a linked folder, decides owner and mode itself.

A kernel also starts when the browser takes no more metadata, for example because its storage is full. Modes and owners that the start or `users.add` could not store hold until that kernel ends, with a warning on the console for each. The next start stores them. If `/root` has never been made private and that can't be stored either, only root can run programs, so that root can remove files. Starting one as another user fails with `EACCES` until `/root` can be made private.

`kernel.supports('users-home')` says whether a kernel does this outside `/home`. It is `false` with `users: 'off'`.

`kernel.users.setHome(name, path)` changes the home of an existing user, which `users.add` never does:

```js
if (kernel.supports('users-set-home')) await kernel.users.setHome('cone', '/srv/homes/cone');
```

It changes only the record in `/etc/passwd`. Programs that start afterwards get the new `HOME`, `PNPM_HOME` and `PATH`. Programs that are running keep the old ones, and no longer find commands the user installed with `pnpm add -g`. No file is moved and no folder is made: move the old home yourself first, or call `users.add({ name })` afterwards to make the new one. `root` and other system accounts are refused with `EPERM`.

A new user's pnpm settings, `~/.config/pnpm/config.yaml`, skip releases less than a day old, except those of `@ai-ecoverse` packages. A config file that already exists is left as it is. A process that isn't root sees only its own user's processes in `ps` and `/proc`. `'report'` checks without refusing (every failure goes to `onDenial`), and `'off'` has no owners at all.

**Sudo** is the kernel's own command. The policy is `/etc/sudoers` and `/etc/sudoers.d/`, in the kernel's own form or the common sudoers(5) subset, and by default lets members of `sudo` ask for any command. A request that needs approval goes to the page's `approve` hook, which answers `'once'`, `'always'` or `'deny'`. With no hook, it's denied. `visudo -c` checks a policy file before you install it. `sudo` elevates only under `'enforce'`.

`sudo` runs a script without `#!` with `/bin/sh`. The rules are about the script's own name, not about `sh`.

With `sudo`, a program started through a link that others can change gets its own name, not the link's, as `argv[0]`. If only root can change the link, it gets the name it always did, which for a program file is the link's. That goes for the interpreter of a script too. The name after `#!/usr/bin/env` is looked up on `sudo`'s own `PATH`, or on one that the line sets with `env -S PATH=…`, and what is found there is part of the approval.

### Protected paths

`createKernel({ protect: { paths: ['/node_modules', '/os'] } })` makes directories that hold code every later process runs read-only for every process, root included, in every `users` mode. Any change there fails with `EROFS`, and the check is made on the path a change really lands on, so a symlink can't get around it. A directory that holds a protected path can't be moved either: `mv` fails before it copies anything. Only processes carrying one of the `writers` tags are exempt.

## Devices

The kernel's `/dev` has the usual `null`, `zero`, `urandom`, terminals, `std*` and `fd/N`. Programs can't add or remove names there; only `/dev/shm` takes files. These devices talk to the page:

### `/dev/sealed`

Talks to the page's secrets vault (`createKernel({ sealed })`). A program asks for a credential (`sealed ask NAME`) and works with a placeholder of the form `fnox_proxy_<24 hex>`. A request that carries a placeholder never reaches the transport as written: the page's fetch hook fills it in, or the kernel refuses it with `403`. So the secret itself never enters a process. The vault's side is [slicc-vault](https://github.com/ai-ecoverse/slicc-vault).

### `/dev/clipboard`

`cat /dev/clipboard` reads the page's clipboard and `cat > /dev/clipboard` writes it, through `createKernel({ clipboard: { read, write } })`.

### `/dev/embedder`

Lets a program ask its page to do what only a page can: open a URL, capture the screen, play or record audio. Each open is one request, written as a line of JSON, optionally followed by data, and the reply streams back. Plain `sh` is enough:

```sh
printf '{"kind":"open.url","url":"%s"}\n' "$url" | cat > /dev/embedder
exec 3<>/dev/embedder
{ printf '%s\n' '{"kind":"audio.transcribe","language":"en"}'; cat speech.wav; } >&3
cat <&3 > text.txt
```

The page answers the kinds it supports with `createKernel({ requests: { kinds, handle } })`. Each kind has a policy saying which users or groups may ask, and the hook gets the caller's pid, user, groups and tag, which a program can't forge.

### Serial devices

Serial ports the page can reach (Web Serial, in seven) appear as `/dev/ttyUSB<n>` and `/dev/ttyACM<n>`, so `cat`, `stty`, `screen`, `picocom` and pyserial use them unchanged. The page adds them with `kernel.devices.add({ path, owner, group, mode })` and answers their opens with `createKernel({ devices: { open } })`. Normal permissions apply, for example `root:dialout 0640`. [slicc-devices](https://github.com/ai-ecoverse/slicc-devices) provides the page side.

### `/proc`

Every process has `/proc/<pid>/` with `cmdline`, `status`, `stat`, `fd/`, `cwd`, `exe` and the rest procps reads, so `ps` and `pgrep` work. `/proc/mounts`, `/proc/version` and a few `/proc/sys` files describe the kernel. With `users: 'enforce'`, `/proc/mounts` and a client's `mounts()` give `none` as a mount's source to a user it is not for. A source that is a path in the kernel, such as another user's private home, is for those who can enter it. Any other source, such as a folder of the computer (`hostfs`, `fsa`) or `s3://…`, is for those who can enter the mount itself. Root sees every source.

When a program gets an I/O error or "No space left on device", the kernel keeps the reason, for example the browser's own error, in `/proc/sys/kernel/slicc_messages`:

```sh
sudo cat /proc/sys/kernel/slicc_messages
```

Each line has the time in UTC, the program with its pid, the call and the reason. The file holds the latest 200 messages, and a repeated one is counted. They are gone after a reload. Only root may read it, because the lines name files, and not through a connection that has only some folders.

### `/sys`

A read-only tree describing the serial devices: `/sys/class/tty/<name>` with `dev` and `uevent`, and, for a device added with USB details (`sys: { idVendor, idProduct, … }`), the USB device directories with vendor, product and serial that Linux tools read.

With the `dmi` option, `/sys/class/dmi/id` links to `/sys/devices/virtual/dmi/id`, which holds one file per field given, the value and a newline, as Linux shows the firmware's DMI table. So `cat /sys/class/dmi/id/bios_version` names the firmware a program runs on. The fields are those Linux shows to every user: `bios_vendor`, `bios_version`, `bios_date`, `bios_release`, `ec_firmware_release`, `sys_vendor`, `product_name`, `product_version`, `product_sku`, `product_family`, `board_vendor`, `board_name`, `board_version`, `board_asset_tag`, `chassis_vendor`, `chassis_type`, `chassis_version` and `chassis_asset_tag`. Serial numbers and UUIDs, which Linux shows only to root, aren't among them. Each value is a printable string of at most 255 characters. Any other field or value makes `createKernel` reject. Without the option there is no `/sys/class/dmi`.

## What you can rely on

- **Permissions are on by default.** Owners, modes and `sudo` are enforced the same way for every kind of program, and `sudo` grants only what the policy and, where asked, the page's `approve` hook allow.
- **Programs reach the network only through what the page passes in:** the transport, an uplink or a DNS forwarder. Nothing else leaves the kernel, and the Node transport refuses the host's own loopback and metadata addresses unless you opt in.
- **JS programs go through the kernel.** Before a program's module loads, the kernel withholds its worker's own storage and network APIs, so its files and network calls go through the kernel. Under Node it gets the same guard, but no sandbox.
- **Secrets stay out of processes.** Sealed values travel as placeholders that the page fills at the edge.
- **Your files are in OPFS** (or on the mount you chose), where the OPFS API sees them. An interrupted directory rename is finished or rolled back at the next boot. If a program has put something at the new name meanwhile, that stays and the directory goes back to its old name. After a rename that failed because the disk is full, you don't have to wait for the next boot: once there is room again, the kernel finishes it when a program looks at one of the two names, with a few seconds between two tries. As long as the rename still needs one of its names, no program can make, move or remove that name. One that tries has the kernel finish the rename first, and then its own call goes on. If there is still no room, the call fails with `ENOSPC`, and with `EBUSY` if something else is in the way. If an older version of the kernel left the rename unfinished, a kernel that has just started can answer `EBUSY` for want of room too, until its next try, which is at most a minute away. A big folder can take longer than that program waits, which is a second: until the files are there, it may still see them where they were. A directory that was to replace an empty one can be in neither place until then, and no program can reach its files. Until then the new directory has the owner and mode of the old one, or, when there is hardly any room for metadata, is closed to everyone but its owner, and to its owner too if it holds files of anyone else. That is also so after a rename that failed because the disk is full. The files in it keep their owners and modes all the same. If the directory is complete under its new name and only the rest under the old one is left, the old name is gone for programs, and the kernel clears the rest later. In Node and in a Durable Object, a directory moves to a free name in one step, so it stays where it was if that rename fails because the disk is full. A single file whose rename fails because the disk is full stays where it is. If it was to replace another file, it may have done so already, and then it keeps its own owner and mode. If a tab is closed while a program in it replaces a file, the name has the old file or the new one, with its own owner and mode, as soon as a program in another tab looks at it. Until then only those who may read both files can read it. Changing the mode, owner or name of a file that is being replaced waits for that, and fails with `EBUSY` after half a second.
- **Linux semantics:** errno values, signals, `fork`, `waitpid`, renames, links and times follow Linux.
- **Many large programs at once:** `rustc`, `cargo`, `zig`, Python and Perl may each grow to 4 GiB, and a browser has room for only so many of them on a page, about a dozen in Safari. When it refuses the next one, the kernel asks for a smaller limit, down to 1 GiB, and then waits until one of the others ends. The start fails with `EAGAIN` if none ends for 30 seconds, or if only the programs that are waiting for it are left.
- **Resource limits** belong to each process and pass to its children across `fork`, spawn and `exec`. The kernel applies `RLIMIT_NOFILE`, 4096 by default, and for Wasm programs `RLIMIT_CPU`; it keeps and reports the other limits without applying them.
- **Compatibility.** The public entries and their types change only additively, and every [homescoop](https://github.com/ai-ecoverse/homescoop) package keeps running. A package that needs a newer kernel says so in `engines["slicc-kernel"]`.

## Related repos

- [slicc-bios](https://github.com/ai-ecoverse/slicc-bios) boots seven into OPFS on this kernel and installs its packages.
- [homescoop](https://github.com/ai-ecoverse/homescoop) builds the programs: bash, coreutils, git, Python and the rest.
- [slicc-jsh](https://github.com/ai-ecoverse/slicc-jsh) runs Node programs as JS programs.
- [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum) is the terminal element for `openTerminal`.
- [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp) drives the browser through the [CDP facade](#browser-automation-cdp).
- [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) links a running seven to a machine: an exit for the network, `hostfs` folders and a browser.
- [slicc-extension](https://github.com/ai-ecoverse/slicc-extension) gives seven a transport without CORS and Chrome's debugger.
- [slicc-vault](https://github.com/ai-ecoverse/slicc-vault) is the other side of `/dev/sealed`.
- [slicc-devices](https://github.com/ai-ecoverse/slicc-devices) serves serial ports as devices.

## Development

```sh
npm install
npm run lint        # Biome, TypeScript and the shared repo rules
npm test            # build, then the integration tests in Chrome for Testing
npm run test:unit   # unit tests in Node, against an in-memory OPFS
npm run models      # the TLA+ models in docs/models/
```

- **The integration tests in [`test/integration/`](test/integration) specify the kernel's behaviour.** They drive real bash, coreutils and test programs through the public API in a cross-origin isolated page, with the harness from [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web); `test/integration/cf/` runs in Node against the async and Cloudflare runtimes. A behaviour change comes with an integration test, and a fix's test fails without the fix: `node tools/on-base.mjs <test files>` shows that on the merge base. Test programs live in `test/integration/fixtures/`, each with its source and `build.sh`.
- **Unit tests** in `test/unit/` stay out of git. The pre-commit hook runs them and requires every changed line in `src/` to be covered.
- **Models:** steps that can interleave across tabs, workers or a crash have a TLA+ model in [`docs/models/`](docs/models), checked with [everystate](https://github.com/mattzcarey/everystate), with a `Broken` configuration per guard that must fail.
- **CI and releases:** `.github/workflows/ci.yml` runs slicc-shared-web's pipeline: lint, the integration tests on 16 shards, a staging deploy of `examples/cloudflare-computer`, and the Claude and Codex reviews. semantic-release publishes every push to `main` to npm; `fix`, `feat` and `perf` commits release, the rest don't.
- **Repo rules:** no comments in code, and no Markdown files besides this README and `AGENTS.md`; the models in `docs/models/` are TLA+, with their prose in their own headers.

## License

Apache-2.0
