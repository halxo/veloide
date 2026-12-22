/** The host refused the request, which says nothing about whether the file exists. */
const REFUSED = new Set([401, 403, 429]);
/** The host answered that the file is gone, so asking again won't help. */
const GONE = new Set([404, 410]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Checks that an upstream download is still reachable, retrying anything that
 * could be temporary.
 *
 * Resolves to `{ state, detail }`, where state is:
 *  - `ok`: the URL returned 2xx
 *  - `dead`: the file is gone, or the host kept failing on every attempt
 *  - `blocked`: the host kept refusing this machine, so the file is unverified
 */
export async function checkLiveUrl(url, { attempts = 3, retryDelayMs = 5000, timeoutMs = 30000 } = {}) {
  let result;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(retryDelayMs * (attempt - 1));
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { state: 'ok', detail: `HTTP ${res.status}` };
      result = { state: REFUSED.has(res.status) ? 'blocked' : 'dead', detail: `HTTP ${res.status}` };
      if (GONE.has(res.status)) return result;
    } catch (err) {
      result = { state: 'dead', detail: `ERR ${err.cause?.code || err.message}` };
    }
  }
  return result;
}
