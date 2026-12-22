import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkLiveUrl } from '../scripts/live-check.mjs';

/** Serves the given status codes in order, repeating the last one. */
async function withServer(statuses, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const status = statuses[Math.min(requests.length, statuses.length - 1)];
    requests.push(req.method);
    res.writeHead(status);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/file.zip`, requests);
  } finally {
    server.close();
  }
}

const opts = { retryDelayMs: 1 };

test('live check passes a reachable URL on the first request', async () => {
  await withServer([200], async (url, requests) => {
    assert.equal((await checkLiveUrl(url, opts)).state, 'ok');
    assert.equal(requests.length, 1);
  });
});

test('live check reports a removed file as dead without retrying', async () => {
  for (const status of [404, 410]) {
    await withServer([status], async (url, requests) => {
      const res = await checkLiveUrl(url, opts);
      assert.equal(res.state, 'dead');
      assert.equal(res.detail, `HTTP ${status}`);
      assert.equal(requests.length, 1);
    });
  }
});

test('live check retries a temporary refusal or server error', async () => {
  for (const status of [403, 429, 503]) {
    await withServer([status, 200], async (url) => {
      assert.equal((await checkLiveUrl(url, opts)).state, 'ok');
    });
  }
});

test('live check reports a host that keeps refusing the runner as blocked', async () => {
  for (const status of [403, 429]) {
    await withServer([status], async (url, requests) => {
      const res = await checkLiveUrl(url, opts);
      assert.equal(res.state, 'blocked');
      assert.equal(res.detail, `HTTP ${status}`);
      assert.equal(requests.length, 3);
    });
  }
});

test('live check reports lasting server and connection errors as dead', async () => {
  await withServer([500], async (url) => {
    assert.equal((await checkLiveUrl(url, opts)).state, 'dead');
  });
  // Port 1 refuses connections.
  assert.equal((await checkLiveUrl('http://127.0.0.1:1/file.zip', opts)).state, 'dead');
});
