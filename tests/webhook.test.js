import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';

const env = {
  ...process.env, PORT: '0', WHATSAPP_TOKEN: 'local-test-token', PHONE_NUMBER_ID: '123',
  VERIFY_TOKEN: 'test-verify', OPENAI_API_KEY: 'local-test-key', MONGODB_URI: ''
};
const secret = 'local-signature-test';

test('server refuses to start without its webhook signing secret', async () => {
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...env, META_APP_SECRET: '' }, stdio: 'ignore'
  });
  assert.equal((await once(child, 'exit'))[0], 1);
});

test('webhook supports verification and rejects missing or wrong signatures', { timeout: 10000 }, async () => {
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...env, META_APP_SECRET: secret }, stdio: ['ignore', 'pipe', 'inherit']
  });
  const exit = once(child, 'exit');
  try {
    let stdout = '';
    const port = await Promise.race([
      (async () => {
        for await (const chunk of child.stdout) {
          stdout += chunk;
          const match = stdout.match(/Server listening on port (\d+)/);
          if (match) return match[1];
        }
        throw new Error('No listening port in server output');
      })(),
      exit.then(() => { throw new Error('Server exited before listening'); })
    ]);
    const url = `http://127.0.0.1:${port}/webhook`;
    assert.equal(await (await fetch(`${url}?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=challenge`)).text(), 'challenge');
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const post = (signature) => fetch(url, {
      method: 'POST', body, headers: {
        'content-type': 'application/json',
        ...(signature ? { 'x-hub-signature-256': signature } : {})
      }
    });
    assert.equal((await post()).status, 401);
    assert.equal((await post(`sha256=${'0'.repeat(64)}`)).status, 401);
    const valid = createHmac('sha256', secret).update(body).digest('hex');
    assert.equal((await post(`sha256=${valid}`)).status, 200);
  } finally {
    child.kill();
    await exit;
  }
});
