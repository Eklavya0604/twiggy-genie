import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { ZodError } from 'zod';
import * as schemas from './schemas.js';
import { cityCenters, getMenu, searchRestaurants } from './catalogue.js';
import { CommerceError } from './errors.js';
import { createSession, hashPassword, hashToken, verifyPassword } from './auth.js';

export function createApp(store, { now = Date.now, enableEval = false, trustProxy = false } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use(express.json({ limit: '32kb' }));
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const authLimit = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false });
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  app.post('/api/auth/signup', authLimit, async (req, res) => {
    const { email, password, profile } = schemas.signup.parse(req.body);
    const passwordHash = await hashPassword(password);
    const session = createSession(now());
    const user = store.createUser(profile, session, email, passwordHash);
    res.status(201).json({ token: session.token, profile: user });
  });

  app.post('/api/auth/login', authLimit, async (req, res) => {
    const { email, password } = schemas.credentials.parse(req.body);
    const row = store.credentialsFor(email);
    if (!await verifyPassword(password, row?.password_hash)) {
      throw new CommerceError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const session = createSession(now());
    store.addSession(row.id, session);
    res.json({ token: session.token, profile: store.authenticate(session.hash) });
  });

  if (enableEval) {
    const evalLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
    app.post('/api/eval/token', evalLimit, (req, res) => {
      const profile = schemas.evalProfile.parse(req.body);
      const [lat, lng] = cityCenters[profile.city];
      const session = createSession(now(), 60 * 60_000);
      store.createUser({ ...profile, address: { label: `${profile.city} city center`, lat, lng } }, session);
      res.json({ token: session.token });
    });
  } else {
    app.post('/api/eval/token', (_req, _res, next) => next(new CommerceError(404, 'NOT_FOUND', 'Route not found.')));
  }

  app.use('/api', (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1];
    const hash = token && hashToken(token);
    const user = hash && store.authenticate(hash);
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer');
      throw new CommerceError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
    }
    req.user = user;
    req.sessionHash = hash;
    next();
  });

  app.post('/api/auth/logout', (req, res) => {
    store.revokeSession(req.sessionHash);
    res.sendStatus(204);
  });
  app.get('/api/profile', (req, res) => res.json(req.user));
  app.put('/api/profile', (req, res) => res.json(store.updateProfile(req.user, schemas.profile.parse(req.body))));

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
  app.post('/api/cart/items', (req, res) => {
    res.json(store.changeCart(req.user, schemas.addItem.parse(req.body), 'add'));
  });
  app.put('/api/cart/items', (req, res) => {
    res.json(store.changeCart(req.user, schemas.editItem.parse(req.body), 'set'));
  });
  app.post('/api/orders/preview', (req, res) => res.json(store.previewOrder(req.user)));
  app.post('/api/orders', (req, res) => {
    const result = store.placeOrder(req.user, schemas.place.parse(req.body).confirmation_id);
    res.status(result.status === 'PLACED' ? 201 : 200).json(result);
  });
  app.get('/api/orders/:id', (req, res) => res.json(store.trackOrder(req.user, schemas.orderId.parse(req.params.id))));
  app.post('/api/orders/:id/cancel', (req, res) => {
    res.json(store.cancelOrder(req.user, schemas.orderId.parse(req.params.id)));
  });

  app.use((_req, _res, next) => next(new CommerceError(404, 'NOT_FOUND', 'Route not found.')));
  app.use((error, _req, res, _next) => {
    if (error instanceof ZodError) {
      return res.status(400).json({ code: 'INVALID_INPUT', issues: error.issues.map(({ path, message }) => ({ path, message })) });
    }
    if (error instanceof CommerceError) {
      return res.status(error.status).json({ code: error.code, message: error.message });
    }
    if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
      return res.status(error.status).json({ code: 'INVALID_BODY', message: 'Send a valid JSON body within 32 KB.' });
    }
    console.error(error);
    return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Something went wrong.' });
  });

  return app;
}
