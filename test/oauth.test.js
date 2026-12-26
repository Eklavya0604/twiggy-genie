import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

test('OAuth 2.1 PKCE flow registers a client, issues an MCP token, and calls /mcp', async () => {
  const store = openStore(':memory:');
  const app = createApp(store);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Sign up a user first.
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'oauth-user@example.com',
        password: 'strong-password-123',
        profile: {
          diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500,
          address: { label: 'Center', lat: 12.9716, lng: 77.5946 },
        },
      }),
    });
    assert.equal(signup.status, 201);

    // 1. Metadata discovery.
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(meta.authorization_endpoint, `${base}/oauth/authorize`);
    assert.equal(meta.token_endpoint, `${base}/oauth/token`);

    // 2. Dynamic client registration.
    const reg = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test Claude', redirect_uris: ['http://127.0.0.1:9999/callback'] }),
    });
    assert.equal(reg.status, 201);
    const { client_id } = await reg.json();

    // 3. PKCE authorize POST.
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz',
        email: 'oauth-user@example.com',
        password: 'strong-password-123',
      }),
    });
    assert.equal(authRes.status, 302);
    const location = new URL(authRes.headers.get('location'));
    assert.equal(location.searchParams.get('state'), 'xyz');
    const code = location.searchParams.get('code');
    assert.ok(code);

    // 4. Token exchange with PKCE verifier.
    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://127.0.0.1:9999/callback',
        client_id,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const { access_token, token_type } = await tokenRes.json();
    assert.equal(token_type, 'Bearer');
    assert.ok(access_token);

    // 5. Access token works on /mcp.
    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpRes.status, 200);

    // 6. Verify OAuth client persists across a fresh createApp(store) instance (simulating restart).
    const restarted = createApp(store).listen(0, '127.0.0.1');
    await once(restarted, 'listening');
    try {
      const checkRes = await fetch(`http://127.0.0.1:${restarted.address().port}/oauth/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256`);
      assert.equal(checkRes.status, 200);
    } finally {
      await new Promise(resolve => restarted.close(resolve));
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});
