export function parentMissOperation(op) {
  return [
    "try: os.lstat(parent); stale = 'found'",
    'except OSError as e: stale = errno.errorcode[e.errno]',
    'try:',
    `    os.${op}(src, parent + '/leaf')`,
    "    result = 'ok'",
    'except OSError as e: result = errno.errorcode[e.errno]',
    "print('result', stale, result, flush=True)",
  ];
}
