const LOST = /\b(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETDOWN|ENETUNREACH|EHOSTUNREACH|TimeoutError)\b/;

/**
 * True when a request got no answer, for example because DeployHub's own network is down.
 * That says nothing about the release, unlike an answer such as "access denied".
 */
export function isConnectionError(err) {
  for (let e = err; e; e = e.cause) {
    if (LOST.test(`${e.code} ${e.name} ${e.message}`)) return true;
  }
  return false;
}
