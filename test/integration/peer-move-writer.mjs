const PUT = [
  'import errno, json, os, sys, time',
  'def put(fd, at=0):',
  '    try:',
  "        got = os.pwrite(fd, b'x', at)",
  '    except OSError as e:',
  "        return 'pwrite', e.errno, None",
  '    try:',
  '        os.fsync(fd)',
  '    except OSError as e:',
  "        return 'fsync', e.errno, got",
  '    return None, None, got',
  'def seen(i, op, code, got):',
  "    return {'i': i, 'call': op, 'errno': code, 'name': errno.errorcode.get(code), 'pwrite': got}",
];

export const WRITER = [
  ...PUT,
  "os.chdir('/root/rc')",
  "open('f', 'w').write('old')",
  "fd = os.open('f', os.O_RDWR)",
  "open('ready', 'w').close()",
  'errs = {}; calls = {}; first = []; n = 0',
  'end = time.time() + 540; stopped = False',
  'while not stopped and time.time() < end:',
  '    op, code, got = put(fd, 3 + n)',
  '    if op:',
  '        errs[code] = errs.get(code, 0) + 1',
  '    if op or got != 1:',
  "        key = f'{op} {code}' if op else f'short {got}'",
  '        calls[key] = calls.get(key, 0) + 1',
  '        if len(first) < 8: first.append(seen(n, op, code, got))',
  '    n += 1',
  "    stopped = os.path.exists('stop')",
  "print(n, errs if stopped else 'gave up before the moves were done')",
  "if calls: print(json.dumps({'calls': calls, 'first': first}), file=sys.stderr)",
].join('\n');

export const lostWrites = (text, writes) =>
  [...Array(writes).keys()].filter((i) => text.charAt(3 + i) !== 'x');

export const LATE = [
  ...PUT,
  "os.chdir('/root/rl')",
  "open('f', 'w').write('old')",
  "fd = os.open('f', os.O_RDWR)",
  "open('ready', 'w').close()",
  "while not os.path.exists('go'): time.sleep(0.01)",
  'op, code, got = put(fd)',
  'try:',
  "    at = {'target': os.readlink('/proc/self/fd/%d' % fd)}",
  'except OSError as e:',
  "    at = {'target': None, 'errno': e.errno, 'name': errno.errorcode.get(e.errno)}",
  "print('wrote' if op is None else f'errno {code}')",
  'if op or got != 1: print(json.dumps(seen(0, op, code, got)), file=sys.stderr)',
  'print(json.dumps(at), file=sys.stderr)',
].join('\n');
