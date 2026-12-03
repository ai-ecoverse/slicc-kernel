# slicc-kernel

README.md is the contract (600+ KB): list its sections with `grep -n '^#' README.md` and read the ones you change.

A program's call reaches the kernel by one route per runtime. A fix covers every route it reaches, with a test row for each:
- WASI and WASIX, pthreads too: `src/process/wasi/`
- Emscripten with its glue, Node's default: `src/realm/live-vfs-fs.ts`, `src/process/process-fds.ts`
- Emscripten with `emscripten: 'kernel'`: `src/process/emscripten/`
- JS programs: `src/process/js/`
- the async host, `blocking: 'async'` (JSPI): `src/async/`

A path walk change keeps `/dev`, `/proc`, `/sys` and `/dev/fd/N` working, through symlinks too: run `test/integration/{dev-*,sysfs,serial-devices,fd-alias*,proc-*}.test.mjs`.

`node tools/on-base.mjs <tests>` runs tests on the merge base, where a fix's new rows must fail.

Steps interleaving across tabs or a crash need a TLA+ model: README's Models.

The reviewers' checklist is `review-prompt` in `.github/workflows/ci.yml`.
