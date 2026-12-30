/**
 * Sends steady requests to an address, as a visitor would, and counts what fails.
 * This is what a claim about downtime has to be based on.
 */
export function startProbe(url, { intervalMs = 100, timeoutMs = 2000 } = {}) {
  const startedAt = Date.now();
  const results = []; // { at, ok } by the time the request was sent
  const open = new Set();

  const send = () => {
    const result = { at: Date.now(), ok: false };
    results.push(result);
    const request = fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual', headers: { Connection: 'close' } })
      .then(async (res) => {
        await res.arrayBuffer();
        result.ok = res.status < 500;
      })
      .catch(() => {})
      .finally(() => open.delete(request));
    open.add(request);
  };
  send();
  const timer = setInterval(send, intervalMs);

  return async function stop() {
    clearInterval(timer);
    await Promise.all(open);
    let longestOutageMs = 0;
    let downSince = null;
    for (const { at, ok } of results) {
      if (!ok) downSince ??= at;
      if (downSince !== null) longestOutageMs = Math.max(longestOutageMs, at - downSince);
      if (ok) downSince = null;
    }
    // Down until the end: count up to now rather than to the last request.
    if (downSince !== null) longestOutageMs = Date.now() - downSince;
    return { requests: results.length, failed: results.filter((r) => !r.ok).length, longestOutageMs, observedMs: Date.now() - startedAt };
  };
}
