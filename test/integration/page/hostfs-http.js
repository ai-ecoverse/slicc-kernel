const json = { 'Content-Type': 'application/json' };

function coded(message, code) {
  return Object.assign(new Error(message), { code });
}

export function httpHostfs(grant, { stall = () => null } = {}) {
  const send = async (path, init) => {
    let response;
    try {
      response = await fetch(`${grant.url}${path}`, {
        ...init,
        headers: { ...init.headers, 'X-Hostfs-Token': grant.token },
      });
    } catch (err) {
      throw coded(`the mock host is unreachable: ${err.message}`, 'ENOTCONN');
    }
    if (response.ok) return response;
    const body = await response.json().catch(() => ({}));
    if (response.headers.get('X-Proxy-Error')) {
      const gone = response.status === 403;
      throw coded(body.error ?? 'refused', gone ? 'ENOTCONN' : 'EACCES');
    }
    throw coded(body.message ?? 'EIO', response.headers.get('X-Hostfs-Errno') ?? 'EIO');
  };
  return {
    capabilities: grant.capabilities ?? {},
    token: grant.token,
    maxIo: grant.capabilities?.maxIo ?? 16 * 1024 * 1024,
    async call(op, body = {}) {
      await stall();
      const r = await send('/api/hostfs', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ op, ...body }),
      });
      return r.json();
    },
    async read(fh, offset, size, ifMatch) {
      await stall();
      const body = JSON.stringify({
        op: 'read',
        fh,
        offset,
        size,
        ...(ifMatch ? { ifMatch } : {}),
      });
      const r = await send('/api/hostfs', { method: 'POST', headers: json, body });
      return new Uint8Array(await r.arrayBuffer());
    },
    async write(fh, offset, bytes) {
      await stall();
      const r = await send('/api/hostfs/write', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Hostfs-Request': JSON.stringify({ fh, offset }),
        },
        body: bytes,
      });
      await r.body?.cancel();
    },
    async watch(signal, onEvent, onOpen) {
      const r = await send('/api/hostfs/watch', { method: 'POST', headers: {}, signal });
      onOpen?.();
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffered += decoder.decode(value, { stream: true });
          const lines = buffered.split('\n');
          buffered = lines.pop();
          for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
        }
      } catch (err) {
        if (!signal.aborted) throw coded(err.message, 'ENOTCONN');
      } finally {
        reader.releaseLock();
      }
    },
  };
}

export function overPort(grant, serveHostfsPort, options = {}) {
  const { port1, port2 } = new MessageChannel();
  const stop = serveHostfsPort(port2, httpHostfs(grant, options));
  return {
    grant: { port: port1, token: grant.token, capabilities: grant.capabilities },
    port2,
    stop,
  };
}
