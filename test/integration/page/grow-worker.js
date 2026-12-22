import '/dist/kernel-worker.js';

const gate = new BroadcastChannel('grow-gate');
let resume;
globalThis[Symbol.for('slicc-kernel.test.syscall')] = async ({ op, request }) => {
  if (op !== 'fd-resize' && request !== 'truncate') return;
  const waiting = new Promise((resolve) => {
    resume = resolve;
  });
  gate.postMessage('held');
  await waiting;
};
gate.onmessage = ({ data }) => {
  if (data === 'resume') resume?.();
};
