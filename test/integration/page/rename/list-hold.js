const channel = new BroadcastChannel('list-hold');
const state = { dir: undefined, half: 0, held: undefined, moves: 0, counting: false };
channel.onmessage = ({ data }) => {
  if (data?.hold !== undefined)
    Object.assign(state, {
      dir: data.hold,
      half: data.half,
      moves: 0,
      counting: true,
      held: undefined,
    });
  if (data?.release) state.held?.go();
  if (data?.seq !== undefined)
    channel.postMessage({
      done: data.seq,
      directoryMove: typeof FileSystemDirectoryHandle.prototype.move,
    });
};
const values = FileSystemDirectoryHandle.prototype.values;
FileSystemDirectoryHandle.prototype.values = function (...args) {
  if (state.dir === undefined || this.name !== state.dir) return values.apply(this, args);
  state.dir = undefined;
  const gate = Promise.withResolvers();
  const finished = Promise.withResolvers();
  state.held = { go: gate.resolve, finished: finished.promise };
  channel.postMessage({ held: this.name });
  const dir = this;
  return (async function* () {
    try {
      await gate.promise;
      yield* values.apply(dir, args);
    } finally {
      finished.resolve();
    }
  })();
};
const move = FileSystemFileHandle.prototype.move;
FileSystemFileHandle.prototype.move = async function (...args) {
  const moved = await move.apply(this, args);
  if (state.counting) {
    state.moves++;
    channel.postMessage({ moves: state.moves });
    if (state.moves === state.half && state.held) {
      state.held.go();
      await Promise.race([
        state.held.finished,
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
  }
  return moved;
};
