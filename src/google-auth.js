import { randomBytes } from 'node:crypto';
import { cookieOptions, createSession } from './auth.js';
import { cityCenters } from './catalogue.js';

const STATE_COOKIE = 'twiggy_google_state';

function originOf(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function readCookie(req, name) {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)(?:;|$)`).exec(req.get('cookie') ?? '');
  return match?.[1];
}

export function mountGoogleAuth(app, store, now = Date.now) {
  const clientId = process.env.GOOGLE_CLIENT_ID ?? '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET ?? '';
  const enabled = Boolean(clientId && clientSecret);
  const pendingReturns = new Map();

  app.get('/api/auth/google/status', (_req, res) => res.json({ enabled }));

  if (!enabled) return;

  app.get('/api/auth/google', (req, res) => {
    const state = randomBytes(24).toString('base64url');
    const redirectUri = `${originOf(req)}/api/auth/google/callback`;
    const returnTo = typeof req.query.return_to === 'string' && req.query.return_to.startsWith('/oauth/authorize?')
      ? req.query.return_to : '/';
    pendingReturns.set(state, returnTo);
    res.cookie(STATE_COOKIE, state, {
      httpOnly: true,
      secure: req.secure || process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/auth/google',
      maxAge: 10 * 60_000,
    });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('prompt', 'select_account');
    res.redirect(302, url.toString());
  });

  app.get('/api/auth/google/callback', async (req, res) => {
    const savedState = readCookie(req, STATE_COOKIE);
    res.clearCookie(STATE_COOKIE, { path: '/api/auth/google' });
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !savedState || state !== savedState) {
      return res.redirect(302, '/?auth_error=google_state');
    }
    try {
      const redirectUri = `${originOf(req)}/api/auth/google/callback`;
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!tokenRes.ok) return res.redirect(302, '/?auth_error=google_token');
      const { access_token } = await tokenRes.json();
      const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${access_token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!userRes.ok) return res.redirect(302, '/?auth_error=google_profile');
      const info = await userRes.json();
      const email = String(info.email ?? '').trim().toLowerCase();
      if (!email || info.email_verified === false) {
        return res.redirect(302, '/?auth_error=google_email');
      }
      const session = createSession(now());
      const existing = store.credentialsFor(email);
      if (existing) {
        store.addSession(existing.id, session);
      } else {
        const [lat, lng] = cityCenters.Bengaluru;
        store.createUser({
          diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500,
          address: { label: 'Bengaluru city center', lat, lng },
          preferences_set: false,
        }, session, email, null);
      }
      const target = pendingReturns.get(state) ?? '/';
      pendingReturns.delete(state);
      res.cookie('twiggy_session', session.token, { ...cookieOptions(req), maxAge: session.expiresAt - now() });
      if (target.startsWith('/oauth/authorize?')) {
        res.cookie('twiggy_oauth_session', session.token, {
          httpOnly: true,
          secure: req.secure || process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          path: '/oauth/authorize',
          maxAge: 5 * 60_000,
        });
        return res.redirect(302, target);
      }
      return res.redirect(302, '/');
    } catch {
      return res.redirect(302, '/?auth_error=google_failed');
    }
  });
}
