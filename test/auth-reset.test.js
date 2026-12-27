import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

test('forgot-password avoids enumeration, sends reset link, rotates password, and invalidates sessions', async () => {
  const sent = [];
  const store = openStore(':memory:');
  const server = createApp(store, {
    sendResetEmail: async payload => { sent.push(payload); },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token) => fetch(`${base}/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  try {
    const signup = await post('/auth/signup', { email: 'reset@example.com', password: 'old-password-1' });
    assert.equal(signup.status, 201);
    const { token: oldSession } = await signup.json();

    // Unknown email returns generic 200 without sending email.
    const unknown = await post('/auth/forgot-password', { email: 'nobody@example.com' });
    assert.equal(unknown.status, 200);
    assert.equal(sent.length, 0);

    // Known email triggers reset link dispatch.
    const known = await post('/auth/forgot-password', { email: 'reset@example.com' });
    assert.equal(known.status, 200);
    assert.equal((await known.json()).email_configured, true);
    assert.equal(sent.length, 1);
    const token = /[?#]reset=([A-Za-z0-9_-]{43})$/.exec(sent[0].resetUrl)?.[1];
    assert.ok(token);
    assert.match(sent[0].resetUrl, /\?reset=/);

    // Resetting password succeeds and revokes old session.
    const reset = await post('/auth/reset-password', { token, password: 'new-password-2' });
    assert.equal(reset.status, 200);
    assert.equal((await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${oldSession}` } })).status, 401);

    // Reusing token fails; old password fails; new password works.
    assert.equal((await post('/auth/reset-password', { token, password: 'another-password-3' })).status, 400);
    assert.equal((await post('/auth/login', { email: 'reset@example.com', password: 'old-password-1' })).status, 401);
    assert.equal((await post('/auth/login', { email: 'reset@example.com', password: 'new-password-2' })).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});

test('forgot-password never leaks reset tokens when no email provider is configured', async () => {
  const prev = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  const store = openStore(':memory:');
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'safe@example.com', password: 'password-123' }),
    });
    const res = await fetch(`${base}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'safe@example.com' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.email_configured, false);
    assert.ok(!JSON.stringify(body).includes('#reset='));
  } finally {
    if (prev !== undefined) process.env.RESEND_API_KEY = prev;
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});
