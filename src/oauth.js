import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { createCredential, hashToken, verifyPassword } from './auth.js';

const CODE_TTL = 5 * 60_000;
function isSafeRedirectUri(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}
const registerSchema = z.object({
  client_name: z.string().trim().min(1).max(120).default('MCP Client'),
  redirect_uris: z.array(z.string().url().refine(isSafeRedirectUri, 'Redirect URIs must use https or loopback http.')).min(1).max(10),
});

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function originOf(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function s256(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function sessionUser(req, store) {
  const cookie = req.get('cookie') ?? '';
  const token = /(?:^|;\s*)twiggy_oauth_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(cookie)?.[1]
    ?? /(?:^|;\s*)twiggy_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(cookie)?.[1];
  return token ? store.authenticate(hashToken(token)) : null;
}

function authorizePage({ clientName, params, error = '', signedIn = false, googleEnabled = false }) {
  const hidden = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join('');
  const returnQuery = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '')).toString();
  const googleHref = `/api/auth/google?return_to=${encodeURIComponent(`/oauth/authorize?${returnQuery}`)}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize ${escapeHtml(clientName)} · Twiggy Genie</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main class="welcome">
    <section class="auth panel">
      <p class="eyebrow">TWIGGY GENIE · MCP AUTHORIZATION</p>
      <h1>Connect ${escapeHtml(clientName)}</h1>
      <p class="muted">${signedIn
        ? 'You are signed in. Approve to grant this AI client access to your Twiggy ordering tools.'
        : 'Sign in to grant this AI client access to your Twiggy ordering tools.'}</p>
      ${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
      <form method="post" action="/oauth/authorize">
        ${hidden}
        ${signedIn ? '' : `
        <label>Email <input name="email" type="email" autocomplete="email" required></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" required></label>`}
        <button type="submit">Approve &amp; Connect</button>
      </form>
      ${!signedIn && googleEnabled ? `<a class="quiet google-btn" href="${escapeHtml(googleHref)}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/><path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/><path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/></svg><span>Continue with Google</span></a>` : ''}
      <p class="fine muted">You can revoke this connection anytime under Connect an AI agent in Twiggy Genie.</p>
    </section>
  </main>
</body>
</html>`;
}

export function mountOAuth(app, store, now = Date.now) {
  const urlEncoded = express.urlencoded({ extended: false, limit: '16kb' });
  const oauthLimit = rateLimit({
    windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'rate_limit', error_description: 'Too many OAuth requests. Try again in a minute.' },
  });

  function validateAuthParams(source) {
    const client = store.getOAuthClient(source.client_id);
    if (!client) return { error: 'Unknown client_id. Register the client first via /oauth/register.' };
    if (source.response_type !== 'code') return { error: 'Only response_type=code is supported.' };
    if (!source.redirect_uri || !client.redirect_uris.includes(source.redirect_uri)) {
      return { error: 'Invalid or unregistered redirect_uri.' };
    }
    if (!source.code_challenge || source.code_challenge_method !== 'S256') {
      return { error: 'PKCE with code_challenge_method=S256 is required.' };
    }
    return { client };
  }

  app.get('/.well-known/oauth-protected-resource', (req, res) => {
    const origin = originOf(req);
    res.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
    });
  });

  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    const origin = originOf(req);
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  });

  app.post('/oauth/register', oauthLimit, (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Provide a client_name and valid redirect_uris.' });
    }
    const client_id = randomUUID();
    const record = {
      client_id,
      client_name: parsed.data.client_name,
      redirect_uris: parsed.data.redirect_uris,
      token_endpoint_auth_method: 'none',
    };
    store.saveOAuthClient(record);
    return res.status(201).json(record);
  });

  app.get('/oauth/authorize', (req, res) => {
    const { client, error } = validateAuthParams(req.query);
    if (error) return res.status(400).type('text/plain').send(error);
    const params = {
      response_type: req.query.response_type,
      client_id: req.query.client_id,
      redirect_uri: req.query.redirect_uri,
      code_challenge: req.query.code_challenge,
      code_challenge_method: req.query.code_challenge_method,
      state: req.query.state ?? '',
    };
    const oauthCookieToken = /(?:^|;\s*)twiggy_oauth_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.get('cookie') ?? '')?.[1];
    const oauthUser = oauthCookieToken ? store.authenticate(hashToken(oauthCookieToken)) : null;
    if (oauthUser) {
      res.clearCookie('twiggy_oauth_session', {
        httpOnly: true,
        secure: req.secure || process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/oauth/authorize',
      });
      const code = randomBytes(32).toString('base64url');
      store.saveOAuthCode(code, {
        userId: oauthUser.id,
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUri: req.query.redirect_uri,
        codeChallenge: req.query.code_challenge,
        expiresAt: now() + CODE_TTL,
      });
      const target = new URL(req.query.redirect_uri);
      target.searchParams.set('code', code);
      if (params.state) target.searchParams.set('state', params.state);
      return res.redirect(302, target.toString());
    }
    const signedIn = Boolean(sessionUser(req, store));
    const googleEnabled = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
    res.set('Cache-Control', 'no-store').type('html')
      .send(authorizePage({ clientName: client.client_name, params, signedIn, googleEnabled }));
  });

  app.post('/oauth/authorize', oauthLimit, urlEncoded, async (req, res) => {
    const site = req.get('sec-fetch-site');
    if (site && !['same-origin', 'none'].includes(site)) return res.status(403).type('text/plain').send('Cross-origin authorization request blocked.');
    const origin = req.get('origin');
    if (origin) {
      try {
        if (new URL(origin).host.toLowerCase() !== (req.get('host') ?? '').toLowerCase()) {
          return res.status(403).type('text/plain').send('Cross-origin authorization request blocked.');
        }
      } catch {
        return res.status(403).type('text/plain').send('Cross-origin authorization request blocked.');
      }
    }
    const { client, error } = validateAuthParams(req.body ?? {});
    if (error) return res.status(400).type('text/plain').send(error);
    const params = {
      response_type: req.body.response_type,
      client_id: req.body.client_id,
      redirect_uri: req.body.redirect_uri,
      code_challenge: req.body.code_challenge,
      code_challenge_method: req.body.code_challenge_method,
      state: req.body.state ?? '',
    };
    let userId = sessionUser(req, store)?.id;
    if (!userId) {
      const email = String(req.body.email ?? '').trim().toLowerCase();
      const password = String(req.body.password ?? '');
      const row = email && store.credentialsFor(email);
      if (!await verifyPassword(password, row?.password_hash)) {
        const googleEnabled = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
        return res.status(401).set('Cache-Control', 'no-store').type('html')
          .send(authorizePage({ clientName: client.client_name, params, error: 'Email or password is incorrect.', googleEnabled }));
      }
      userId = row.id;
    }
    const code = randomBytes(32).toString('base64url');
    store.saveOAuthCode(code, {
      userId,
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri: req.body.redirect_uri,
      codeChallenge: req.body.code_challenge,
      expiresAt: now() + CODE_TTL,
    });
    const target = new URL(req.body.redirect_uri);
    target.searchParams.set('code', code);
    if (params.state) target.searchParams.set('state', params.state);
    return res.redirect(302, target.toString());
  });

  function extractClientId(req) {
    const bodyId = String(req.body?.client_id ?? '').trim();
    if (bodyId) return bodyId;
    const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(req.get('authorization') ?? '');
    if (!match) return '';
    try {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      const rawId = sep >= 0 ? decoded.slice(0, sep) : decoded;
      return decodeURIComponent(rawId.replaceAll('+', '%20')).trim();
    } catch {
      return '';
    }
  }

  app.post('/oauth/token', oauthLimit, urlEncoded, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const grant_type = String(req.body?.grant_type ?? '').trim();
    const code = String(req.body?.code ?? '').trim();
    const redirect_uri = String(req.body?.redirect_uri ?? '').trim();
    const code_verifier = String(req.body?.code_verifier ?? '').trim();
    const client_id = extractClientId(req);
    if (grant_type !== 'authorization_code') {
      return res.status(400).json({ error: 'unsupported_grant_type' });
    }
    if (!code || !client_id || !redirect_uri || !code_verifier) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'Missing required authorization code exchange parameter.' });
    }
    const entry = store.consumeOAuthCode(code);
    if (!entry) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code is invalid, expired, or already used.' });
    }
    if (entry.clientId !== client_id || entry.redirectUri !== redirect_uri
      || !safeEqual(s256(code_verifier), entry.codeChallenge)) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code did not match client, redirect URI, or PKCE verifier.' });
    }
    const credential = createCredential();
    const metadata = store.issueAgentToken({ id: entry.userId }, `${entry.clientName} (OAuth)`, credential);
    const expires_in = Math.max(1, Math.floor((metadata.expires_at - now()) / 1000));
    return res.json({ access_token: credential.token, token_type: 'Bearer', expires_in });
  });
}
