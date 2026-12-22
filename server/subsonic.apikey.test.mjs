import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

// the config is read once at import, so the key has to be there before it
process.env.NAVIDROME_URL = 'http://navidrome.test';
process.env.NAVIDROME_USER = 'ignored';
process.env.NAVIDROME_PASSWORD = 'ignored';
process.env.NAVIDROME_API_KEY = 'secret-key';
const { ApiError, call, nativeTotal, serverInfo } = await import('./subsonic.mjs');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const stub = (response) => {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(new URL(url));
    return new Response(JSON.stringify({ 'subsonic-response': response }));
  };
  return urls;
};

test('an API key replaces user, token and salt', async () => {
  const urls = stub({ status: 'ok' });
  await call('ping');
  const params = urls[0].searchParams;
  assert.equal(params.get('apiKey'), 'secret-key');
  // Navidrome answers code 43 when a key comes with any other credentials
  for (const name of ['u', 't', 's', 'p']) assert.equal(params.has(name), false, `${name} must not be sent`);
});

test('a refused API key is a 401', async () => {
  stub({ status: 'failed', error: { code: 44, message: 'Invalid API key' } });
  await assert.rejects(call('ping'), (err) => err instanceof ApiError && err.status === 401);
});

test('no native total, and no password sign-in, with an API key', async () => {
  const urls = stub({ status: 'ok' });
  assert.equal(await nativeTotal('album'), null);
  assert.equal(urls.length, 0);
});

test('the account name comes from the server, once, and a failure is retried', async () => {
  stub({ status: 'failed', error: { code: 0, message: 'starting' } });
  await assert.rejects(serverInfo(), ApiError);

  const urls = stub({ status: 'ok', tokenInfo: { username: 'juuku' } });
  assert.deepEqual(await serverInfo(), { url: 'http://navidrome.test', user: 'juuku' });
  await serverInfo();
  assert.deepEqual(urls.map((url) => url.pathname), ['/rest/tokenInfo']);
});
