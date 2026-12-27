import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import * as schemas from './schemas.js';
import { cityCenters, getMenu, searchRestaurants } from './catalogue.js';
import { CommerceError } from './errors.js';
import { browserToken, cookieOptions, createCredential, createSession, hashPassword, hashToken, requireBearer, sessionCookieToken, verifyPassword } from './auth.js';
import { mountRiderRoutes } from './rider-auth.js';
import { mcpHandler } from './mcp.js';
import { mountGoogleAuth } from './google-auth.js';
import { mountOAuth } from './oauth.js';
import { genieHandler } from './genie.js';
import { createNotificationEngine } from './notifications.js';
import { createOllamaModel } from './ollama.js';
import { createDemoPaymentService, DEMO_BANKS } from './payments.js';
import { createWeatherService } from './weather.js';
import { buildOpenApiSpec } from './openapi.js';

export function createApp(store, {
  now = Date.now, enableEval = false, trustProxy = false, mcpAllowedOrigins = [],
  model = createOllamaModel({ endpoint: 'http://127.0.0.1:11434', model: 'qwen2.5-coder:3b' }),
  notifications = createNotificationEngine(store),
  paymentService = createDemoPaymentService({ now }),
  weatherService = createWeatherService({ now }),
  riderHost = (process.env.RIDER_HOST ?? 'riderstwiggy.adityavaish.dev').trim().toLowerCase(),
  customerHost = (process.env.CUSTOMER_HOST ?? 'twiggy.adityavaish.dev').trim().toLowerCase(),
  sendResetEmail = null,
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), geolocation=(self), microphone=(self)',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(['/api', '/mcp'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(['/api', '/mcp'], rateLimit({
    windowMs: 60_000, limit: 1200, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { code: 'RATE_LIMIT', message: 'Too many requests. Try again in a minute.' },
  }));
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' && (req.path === '/auth/google' || req.path === '/auth/google/callback')) return next();
    const site = req.get('sec-fetch-site');
    if (site && !['same-origin', 'none'].includes(site)) return res.status(403).json({ code: 'CROSS_ORIGIN' });
    const origin = req.get('origin');
    if (origin) {
      try {
        if (new URL(origin).host.toLowerCase() !== (req.get('host') ?? '').toLowerCase()) {
          return res.status(403).json({ code: 'CROSS_ORIGIN' });
        }
      } catch {
        return res.status(403).json({ code: 'CROSS_ORIGIN' });
      }
    }
    next();
  });
  app.use(express.json({ limit: '32kb', inflate: false }));
  const isRiderHost = req => Boolean(riderHost) && (req.get('host') ?? '').split(':')[0].toLowerCase() === riderHost;
  const isCustomerHost = req => Boolean(customerHost) && customerHost !== riderHost
    && (req.get('host') ?? '').split(':')[0].toLowerCase() === customerHost;
  app.use((req, res, next) => {
    if (isCustomerHost(req)) {
      const p = req.path;
      if (p === '/rider' || p === '/rider.html' || p === '/rider.js' || p.startsWith('/api/rider/')) {
        return res.status(404).json({ code: 'NOT_FOUND', message: 'Use the delivery partner host for rider access.' });
      }
      return next();
    }
    if (!isRiderHost(req)) return next();
    const p = req.path;
    const allowedStatic = p === '/' || p === '/rider' || p === '/rider.html' || p === '/rider.js'
      || p === '/styles.css' || p === '/health' || p === '/api/cities'
      || p === '/manifest.webmanifest' || p.startsWith('/images/') || p.startsWith('/api/rider/');
    if (!allowedStatic) {
      return res.status(404).json({ code: 'NOT_FOUND', message: 'This endpoint is not available on the delivery partner host.' });
    }
    if (p === '/') return res.sendFile(fileURLToPath(new URL('../public/rider.html', import.meta.url)));
    return next();
  });
  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));
  app.get('/profile', (_req, res) => {
    res.sendFile(fileURLToPath(new URL('../public/profile.html', import.meta.url)));
  });
  app.get('/pay', (_req, res) => {
    res.sendFile(fileURLToPath(new URL('../public/pay.html', import.meta.url)));
  });
  app.get('/payment-success', (_req, res) => {
    res.sendFile(fileURLToPath(new URL('../public/payment-success.html', import.meta.url)));
  });
  app.get('/rider', (_req, res) => {
    res.sendFile(fileURLToPath(new URL('../public/rider.html', import.meta.url)));
  });
  app.get('/api-docs', (_req, res) => {
    res.sendFile(fileURLToPath(new URL('../public/api-docs.html', import.meta.url)));
  });

  const authLimit = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false });
  const perAccount = limit => rateLimit({
    windowMs: 60_000, limit, keyGenerator: req => req.user.id, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { code: 'RATE_LIMIT', message: 'Too many requests. Try again in a minute.' },
  });
  function sendSession(req, res, session, profile) {
    if (req.get('X-Twiggy-Client') !== 'web') return res.json({ token: session.token, ...(profile && { profile }) });
    const previous = browserToken(req);
    if (previous) store.revokeSession(hashToken(previous));
    res.cookie('twiggy_session', session.token, { ...cookieOptions(req), maxAge: session.expiresAt - now() });
    return res.json({ signed_in: true });
  }
  const authenticate = requireBearer(store);
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/cities', (_req, res) => res.json({ cities: cityCenters, demo_enabled: enableEval }));
  app.get('/api/openapi.json', (req, res) => {
    const origin = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.json(buildOpenApiSpec(origin));
  });
  const sharedWriteLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });
  app.get('/api/shared', (req, res) => res.json(store.readShare(schemas.capability.parse(req.get('X-Twiggy-Share')))));
  app.post('/api/shared/messages', sharedWriteLimit, (req, res) => {
    const key = schemas.capability.parse(req.get('X-Twiggy-Share'));
    const body = schemas.sharedGuestMessage.parse(req.body);
    store.postSharedMessage(key, body);
    res.status(201).json(store.readShare(key));
  });
  app.post('/api/shared/items', sharedWriteLimit, (req, res) => {
    const key = schemas.capability.parse(req.get('X-Twiggy-Share'));
    const body = schemas.sharedGuestItem.parse(req.body);
    store.addSharedItem(key, body);
    res.status(201).json(store.readShare(key));
  });
  mountOAuth(app, store, now);
  mountGoogleAuth(app, store, now);
  app.all('/mcp', requireBearer(store, { allowAgent: true }), perAccount(240), mcpHandler(store, mcpAllowedOrigins));

  app.post('/api/auth/signup', authLimit, async (req, res) => {
    const { email, password, profile: inputProfile } = schemas.signup.parse(req.body);
    const [lat, lng] = cityCenters.Bengaluru;
    const userProfile = inputProfile ?? {
      diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500,
      address: { label: 'Bengaluru city center', lat, lng },
      preferences_set: false,
    };
    const passwordHash = await hashPassword(password);
    const session = createSession(now());
    const user = store.createUser(userProfile, session, email, passwordHash);
    sendSession(req, res.status(201), session, user);
  });

  app.post('/api/auth/login', authLimit, async (req, res) => {
    const { email, password } = schemas.credentials.parse(req.body);
    const row = store.credentialsFor(email);
    if (!await verifyPassword(password, row?.password_hash)) {
      throw new CommerceError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const session = createSession(now());
    store.addSession(row.id, session);
    sendSession(req, res, session, store.authenticate(session.hash));
  });

  app.post('/api/auth/forgot-password', authLimit, async (req, res) => {
    const { email } = schemas.forgotPassword.parse(req.body);
    const resendKey = process.env.RESEND_API_KEY ?? '';
    const emailConfigured = Boolean(sendResetEmail || resendKey);
    const genericMessage = emailConfigured
      ? 'If an account exists for that email, a password reset link has been sent (valid for 15 minutes).'
      : 'Email delivery is not configured on this server yet. If you signed up with Google, use Continue with Google — or set RESEND_API_KEY on the server to enable reset emails.';
    if (emailConfigured) {
      const cred = createCredential();
      const exists = store.createPasswordReset(email, cred.hash);
      if (exists) {
        const origin = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
        const resetUrl = `${origin}/?reset=${cred.token}`;
        try {
          if (sendResetEmail) {
            await sendResetEmail({ to: email, resetUrl });
          } else {
            await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${resendKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                from: process.env.EMAIL_FROM || 'Twiggy Genie <onboarding@resend.dev>',
                to: [email],
                subject: 'Reset your Twiggy Genie password',
                text: `Reset your Twiggy Genie password (valid for 15 minutes):\n\n${resetUrl}\n\nIf you did not request this, you can safely ignore this email.`,
                html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:20px">
                  <h2 style="color:#065f46">Reset your Twiggy Genie password</h2>
                  <p>Click the button below to choose a new password. This link expires in 15 minutes.</p>
                  <p style="margin:24px 0"><a href="${resetUrl}" style="background:#047857;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block">Reset password</a></p>
                  <p style="color:#64748b;font-size:13px">Or paste this link into your browser:<br>${resetUrl}</p>
                  <p style="color:#64748b;font-size:12px">If you did not request this, you can safely ignore this email.</p>
                </div>`,
              }),
              signal: AbortSignal.timeout(10_000),
            });
          }
        } catch {
          console.error('Password reset email dispatch failed.');
        }
      }
    }
    res.json({ ok: true, email_configured: emailConfigured, message: genericMessage });
  });

  app.post('/api/auth/reset-password', authLimit, async (req, res) => {
    const { token, password } = schemas.resetPassword.parse(req.body);
    const passwordHash = await hashPassword(password);
    if (!store.resetPasswordWithToken(hashToken(token), passwordHash)) {
      throw new CommerceError(400, 'INVALID_RESET_TOKEN', 'This reset link is invalid or has expired. Request a new one.');
    }
    res.json({ ok: true, message: 'Password updated! Sign in with your new password.' });
  });

  // Separate modular auth & routes for delivery agents (riders).
  mountRiderRoutes(app, store, now, notifications, { authLimit });

  if (enableEval) {
    const evalLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
    app.post('/api/eval/token', evalLimit, (req, res) => {
      const profile = schemas.evalProfile.parse(req.body);
      const [lat, lng] = cityCenters[profile.city];
      const session = createSession(now(), 60 * 60_000);
      store.createUser({ ...profile, address: { label: `${profile.city} city center`, lat, lng } }, session);
      sendSession(req, res, session);
    });
  } else {
    app.post('/api/eval/token', (_req, _res, next) => next(new CommerceError(404, 'NOT_FOUND', 'Route not found.')));
  }

  // Allow plain top-level browser tab navigation (<a target="_blank">) to load read-only HTML invoices using the SameSite=Strict cookie.
  app.get('/api/orders/:id/invoice', (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1]
      ?? (!req.get('authorization') && sessionCookieToken(req));
    const hash = token && hashToken(token);
    const user = hash && store.authenticate(hash);
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' });
    }
    req.user = user;
    req.sessionHash = hash;
    return next();
  }, (req, res) => {
    const order = store.trackOrder(req.user, schemas.orderId.parse(req.params.id));
    const esc = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const rows = order.items.map(item => `<tr><td>${esc(item.name)}</td><td>${item.quantity}</td><td>₹${item.price}</td><td>₹${item.subtotal}</td></tr>`).join('');
    const pay = order.payment ?? { method: 'COD', status: 'PENDING', transaction_id: `COD-${order.id.slice(0, 8).toUpperCase()}` };
    const payLabel = `${esc(pay.method)}${pay.instrument_label ? ` (${esc(pay.instrument_label)})` : ''} · ${esc(pay.status)}`;
    const modeLine = order.fulfillment_mode === 'DINE_IN'
      ? `Fulfillment: Dine-In Pre-Order${order.party_size ? ` · Table for ${order.party_size}` : ''}${order.dine_in_at ? ` · Arrival: ${esc(new Date(order.dine_in_at).toLocaleString())}` : ''}`
      : `Deliver to: ${esc(order.address.label)} (${order.eta_minutes} min ETA)`;
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Invoice · ${esc(order.id.slice(0, 8))} · Twiggy Genie</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main class="panel invoice">
    <div class="order-card-head">
      <div>
        <p class="eyebrow">TWIGGY GENIE · INVOICE</p>
        <h1>Order Receipt</h1>
      </div>
      <span class="badge${order.status === 'CANCELLED' ? ' cancelled' : order.status === 'DELIVERED' ? ' delivered' : ''}">${esc(order.status.replaceAll('_', ' '))}</span>
    </div>
    <p class="muted fine">Order ID: ${esc(order.id)}<br>Placed: ${esc(new Date(order.placed_at).toLocaleString())}<br>${modeLine}<br>Payment: ${payLabel}<br>Transaction ID: ${esc(pay.transaction_id)}</p>
    <table class="invoice-table">
      <thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Subtotal</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="3"><strong>Total (INR)</strong></td><td><strong>₹${order.total}</strong></td></tr></tfoot>
    </table>
    <p class="muted fine">Use your browser’s Print button (Ctrl+P) to save as PDF. ${pay.method === 'COD' ? 'Payment method: Pay on Delivery.' : 'Demo online payment — no real money was charged.'}</p>
  </main>
</body>
</html>`);
  });

  const accountLimit = perAccount(240);
  app.use('/api', (req, res, next) => (req.path.startsWith('/rider/') ? next() : authenticate(req, res, next)));
  app.use('/api', (req, res, next) => (req.path.startsWith('/rider/') ? next() : accountLimit(req, res, next)));

  app.get('/api/agent-tokens', (req, res) => res.json(store.agentTokens(req.user)));
  app.post('/api/agent-tokens', perAccount(6), (req, res) => {
    const { name } = schemas.agentTokenInput.parse(req.body);
    const credential = createCredential();
    const metadata = store.issueAgentToken(req.user, name, credential);
    res.status(201).json({ ...metadata, token: credential.token });
  });
  app.delete('/api/agent-tokens/:id', (req, res) => {
    store.revokeAgentToken(req.user, schemas.agentTokenId.parse(req.params.id));
    res.sendStatus(204);
  });
  app.post('/api/auth/logout', (req, res) => {
    store.revokeSession(req.sessionHash);
    if (browserToken(req)) res.clearCookie('twiggy_session', cookieOptions(req));
    res.sendStatus(204);
  });
  app.get('/api/profile', (req, res) => res.json(req.user));
  app.put('/api/profile', (req, res) => res.json(store.updateProfile(req.user, schemas.profile.parse(req.body))));
  function baseProfile(user) {
    return {
      city: user.city,
      diet: user.diet,
      allergens: user.allergens,
      budget: user.budget,
      address: user.address,
      ...(user.saved_addresses && { saved_addresses: user.saved_addresses }),
    };
  }
  app.patch('/api/profile', (req, res) => {
    const patch = schemas.profilePatch.parse(req.body);
    const current = baseProfile(req.user);
    const nextCity = patch.city ?? current.city;
    let nextAddress = patch.address ?? current.address;
    if (patch.city && patch.city !== current.city && !patch.address) {
      const [lat, lng] = cityCenters[nextCity];
      nextAddress = { label: `${nextCity} city center`, lat, lng };
    }
    const merged = schemas.profile.parse({
      ...current,
      ...patch,
      city: nextCity,
      address: nextAddress,
    });
    res.json(store.updateProfile(req.user, merged));
  });
  app.get('/api/profile/addresses', (req, res) => {
    res.json({ addresses: req.user.saved_addresses ?? [] });
  });
  app.post('/api/profile/addresses', (req, res) => {
    const entry = schemas.savedAddress.parse(req.body);
    const existing = req.user.saved_addresses ?? [];
    if (existing.length >= 20) {
      throw new CommerceError(409, 'ADDRESS_LIMIT', 'You can save up to 20 addresses.');
    }
    const next = [...existing, entry];
    const updated = store.updateProfile(req.user, { ...baseProfile(req.user), saved_addresses: next });
    res.status(201).json({ addresses: updated.saved_addresses ?? [], profile: updated });
  });
  app.put('/api/profile/addresses/:index', (req, res) => {
    const raw = req.params.index;
    if (!/^\d+$/.test(raw)) throw new CommerceError(400, 'INVALID_INPUT', 'Address index must be a non-negative integer.');
    const index = Number(raw);
    const existing = req.user.saved_addresses ?? [];
    if (index < 0 || index >= existing.length) {
      throw new CommerceError(404, 'ADDRESS_NOT_FOUND', 'Saved address not found.');
    }
    const entry = schemas.savedAddress.parse(req.body);
    const previous = existing[index];
    const next = existing.map((item, i) => (i === index ? entry : item));
    const current = baseProfile(req.user);
    const address = req.user.address?.label === previous.address
      ? { ...current.address, label: entry.address }
      : current.address;
    const updated = store.updateProfile(req.user, { ...current, address, saved_addresses: next });
    res.json({ addresses: updated.saved_addresses ?? [], profile: updated });
  });
  app.delete('/api/profile/addresses/:index', (req, res) => {
    const raw = req.params.index;
    if (!/^\d+$/.test(raw)) throw new CommerceError(400, 'INVALID_INPUT', 'Address index must be a non-negative integer.');
    const index = Number(raw);
    const existing = req.user.saved_addresses ?? [];
    if (index < 0 || index >= existing.length) {
      throw new CommerceError(404, 'ADDRESS_NOT_FOUND', 'Saved address not found.');
    }
    const next = existing.filter((_, i) => i !== index);
    const updated = store.updateProfile(req.user, { ...baseProfile(req.user), saved_addresses: next });
    res.json({ addresses: updated.saved_addresses ?? [], profile: updated });
  });
  app.get('/api/weather', async (req, res) => {
    res.json(await weatherService.getSuggestion(req.user.city));
  });
  app.post('/api/genie/chat', perAccount(30), genieHandler(store, model, now, weatherService));
  app.get('/api/genie/conversations', (req, res) => res.json(store.conversations(req.user)));
  app.post('/api/genie/conversations', (req, res) => res.status(201).json(store.newConversation(req.user)));
  app.get('/api/genie/conversations/:id', (req, res) => res.json(store.transcript(req.user, schemas.orderId.parse(req.params.id))));
  app.post('/api/genie/conversations/:id/share', (req, res) => {
    const opts = schemas.shareOptions.parse(req.body ?? {});
    res.json(store.shareChat(req.user, schemas.orderId.parse(req.params.id), { allowGroup: Boolean(opts.allow_group) }));
  });
  app.delete('/api/genie/conversations/:id/share', (req, res) => {
    store.revokeShare(req.user, schemas.orderId.parse(req.params.id));
    res.sendStatus(204);
  });

  app.post('/api/restaurants/search', (req, res) => {
    res.json(searchRestaurants(req.user, schemas.search.parse(req.body ?? {})));
  });
  app.get('/api/restaurants/:id/menu', (req, res) => {
    res.json(getMenu(req.user, schemas.restaurantId.parse(req.params.id), {}));
  });
  app.post('/api/restaurants/:id/menu', (req, res) => {
    res.json(getMenu(req.user, schemas.restaurantId.parse(req.params.id), schemas.dishFilters.parse(req.body ?? {})));
  });

  app.get('/api/cart', (req, res) => res.json(store.loadCart(req.user)));
  app.delete('/api/cart', (req, res) => res.json(store.clearCart(req.user)));
  app.put('/api/cart/fulfillment', (req, res) => res.json(store.setCartFulfillment(req.user, schemas.fulfillment.parse(req.body))));
  app.post('/api/cart/group', (req, res) => res.json(store.inviteGroup(req.user)));
  app.delete('/api/cart/group', (req, res) => { store.closeGroup(req.user); res.sendStatus(204); });
  app.get('/api/group', (req, res) => res.json(store.groupMenu(req.user, schemas.capability.parse(req.get('X-Twiggy-Group')))));
  app.post('/api/group/items', (req, res) => {
    const input = schemas.addItem.pick({ dish_id: true, quantity: true, note: true }).parse(req.body);
    store.changeCart(req.user, input, 'add', schemas.capability.parse(req.get('X-Twiggy-Group')));
    res.json({ added: input.quantity, dish_id: input.dish_id });
  });
  app.post('/api/cart/items', (req, res) => {
    res.json(store.changeCart(req.user, schemas.addItem.parse(req.body), 'add'));
  });
  app.put('/api/cart/items', (req, res) => {
    res.json(store.changeCart(req.user, schemas.editItem.parse(req.body), 'set'));
  });
  app.post('/api/orders/preview', (req, res) => res.json(store.previewOrder(req.user)));
  app.get('/api/orders', (req, res) => res.json({ orders: store.listOrders(req.user) }));
  app.post('/api/orders', (req, res) => {
    const { confirmation_id, idempotency_key } = schemas.place.parse(req.body);
    const result = store.placeOrder(req.user, confirmation_id, idempotency_key ?? req.get('Idempotency-Key') ?? null);
    if (result.status === 'PLACED') void notifications.notifyOrderStatus(req.user.id, result.order).catch(() => {});
    res.status(result.status === 'PLACED' ? 201 : 200).json(result);
  });
  app.get('/api/payments/banks', (_req, res) => res.json({ gateway: paymentService.gateway, banks: DEMO_BANKS }));
  app.post('/api/payments/sessions', perAccount(20), (req, res) => {
    const { confirmation_id, idempotency_key } = schemas.paymentSessionInput.parse(req.body);
    const out = store.createPaymentSession(req.user, confirmation_id, idempotency_key ?? req.get('Idempotency-Key') ?? null, paymentService);
    if (out.reconfirm_required) {
      return res.status(200).json({ status: 'RECONFIRM_REQUIRED', ...out.preview });
    }
    return res.status(out.replayed ? 200 : 201).json(out.session);
  });
  app.get('/api/payments/sessions/:id', (req, res) => {
    res.json(store.getPaymentSession(req.user, schemas.orderId.parse(req.params.id)));
  });
  app.post('/api/payments/sessions/:id/process', perAccount(20), (req, res) => {
    const id = schemas.orderId.parse(req.params.id);
    const input = schemas.processPaymentInput.parse(req.body);
    const out = store.processPaymentSession(req.user, id, input, paymentService);
    if (!out.replayed && out.session.status === 'SUCCESS' && out.session.order) {
      void notifications.notifyOrderStatus(req.user.id, out.session.order).catch(() => {});
    }
    res.json(out.session);
  });
  app.post('/api/payments/sessions/:id/cancel', perAccount(20), (req, res) => {
    res.json(store.cancelPaymentSession(req.user, schemas.orderId.parse(req.params.id)));
  });
  app.get('/api/notifications/config', (req, res) => {
    const deviceCount = store.pushSubscriptionCount(req.user.id);
    res.json({ enabled: notifications.enabled, publicKey: notifications.publicKey, subscribed: deviceCount > 0, deviceCount });
  });
  app.post('/api/notifications/subscribe', (req, res) => {
    const subscription = schemas.pushSubscription.parse(req.body);
    const deviceCount = store.savePushSubscription(req.user, subscription, req.get('user-agent') ?? '');
    res.status(201).json({ subscribed: true, deviceCount });
  });
  app.delete('/api/notifications/subscribe', (req, res) => {
    const { endpoint } = schemas.pushUnsubscribe.parse(req.body ?? {});
    const deviceCount = store.removePushSubscription(req.user, endpoint);
    res.json({ subscribed: deviceCount > 0, deviceCount });
  });
  app.post('/api/notifications/test', perAccount(6), async (req, res) => {
    res.json(await notifications.sendTest(req.user));
  });
  app.get('/api/orders/:id', (req, res) => res.json(store.trackOrder(req.user, schemas.orderId.parse(req.params.id))));
  app.get('/api/orders/:id/events', (req, res) => {
    const id = schemas.orderId.parse(req.params.id);
    const first = store.trackOrder(req.user, id);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    let lastSnapshot = '';
    function publish(order) {
      const payload = { id, status: order.status, ...(order.delivery_agent && { delivery_agent: order.delivery_agent }) };
      const snap = JSON.stringify(payload);
      if (snap !== lastSnapshot) {
        lastSnapshot = snap;
        res.write(`data: ${snap}\n\n`);
      }
      if (['DELIVERED', 'CANCELLED'].includes(order.status)) res.end();
    }
    publish(first);
    if (!res.writableEnded) {
      const timer = setInterval(() => {
        if (!store.authenticate(req.sessionHash)) return res.end();
        publish(store.trackOrder(req.user, id));
      }, 1000);
      res.once('close', () => clearInterval(timer));
    }
  });
  app.post('/api/orders/:id/cancel', (req, res) => {
    const order = store.cancelOrder(req.user, schemas.orderId.parse(req.params.id));
    void notifications.notifyOrderStatus(req.user.id, order).catch(() => {});
    res.json(order);
  });

  app.use((_req, _res, next) => next(new CommerceError(404, 'NOT_FOUND', 'Route not found.')));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ZodError) {
      return res.status(400).json({ code: 'INVALID_INPUT', issues: error.issues.map(({ path, message }) => ({ path, message })) });
    }
    if (error instanceof CommerceError) {
      return res.status(error.status).json({ code: error.code, message: error.message });
    }
    if (['entity.parse.failed', 'entity.too.large', 'encoding.unsupported', 'charset.unsupported'].includes(error.type)) {
      return res.status(error.status).json({ code: 'INVALID_BODY', message: 'Send a valid JSON body within 32 KB.' });
    }
    console.error('Unexpected HTTP request failure');
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Something went wrong.' });
  });

  return app;
}
