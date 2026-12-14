# slicc-kernel

Integration tests in `test/integration/` specify behaviour: a behaviour change adds one. README.md is for people: update it when what users see or type changes.

A fix covers every runtime route into the kernel it reaches, with a test row for each:
- WASI and WASIX, pthreads too: `src/process/wasi/`
- Emscripten with its glue, Node's default: `src/realm/live-vfs-fs.ts`, `src/process/process-fds.ts`
- Emscripten with `emscripten: 'kernel'`: `src/process/emscripten/`
- JS programs: `src/process/js/`
- the async host, `blocking: 'async'` (JSPI): `src/async/`

A path walk change keeps `/dev`, `/proc`, `/sys` and `/dev/fd/N` working, through symlinks too: run `test/integration/{dev-*,sysfs,serial-devices,fd-alias*,proc-*}.test.mjs`.

`node tools/on-base.mjs <tests>` runs tests on the merge base, where a fix's new rows must fail.

Steps interleaving across tabs or a crash need a TLA+ model: `docs/models/`.

Reviewers' checklist: `review-prompt` in `.github/workflows/ci.yml`.
