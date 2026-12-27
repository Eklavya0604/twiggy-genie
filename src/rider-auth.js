import { cookieOptions, createSession, hashPassword, hashToken, verifyPassword } from './auth.js';
import { cityCenters } from './catalogue.js';
import { CommerceError } from './errors.js';
import * as schemas from './schemas.js';

export const RIDER_COOKIE_NAME = 'twiggy_rider_session';

export function riderCookieOptions(req) {
  return { ...cookieOptions(req), path: '/api/rider' };
}

export function riderCookieToken(req) {
  if (req.get('X-Twiggy-Client') !== 'web' || req.get('authorization')) return;
  return /(?:^|;\s*)twiggy_rider_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.get('cookie') ?? '')?.[1];
}

export function requireRider(store) {
  return (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1]
      ?? riderCookieToken(req);
    const hash = token && hashToken(token);
    const rider = hash && store.authenticateRider(hash);
    if (!rider) {
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ code: 'UNAUTHORIZED', message: 'A valid delivery agent session is required.' });
    }
    if (riderCookieToken(req) && req.get('X-Twiggy-Rider-Account') && req.get('X-Twiggy-Rider-Account') !== rider.id) {
      return res.status(409).json({ code: 'ACCOUNT_CHANGED', message: 'Your partner account changed in another tab. Reload to continue.' });
    }
    req.rider = rider;
    req.riderSessionHash = hash;
    next();
  };
}

function sendRiderSession(req, res, store, session, rider, now) {
  if (req.get('X-Twiggy-Client') !== 'web') return res.json({ token: session.token, rider });
  const previous = riderCookieToken(req);
  if (previous) store.revokeRiderSession(hashToken(previous));
  res.cookie(RIDER_COOKIE_NAME, session.token, { ...riderCookieOptions(req), maxAge: session.expiresAt - now() });
  return res.json({ signed_in: true, rider });
}

export function mountRiderRoutes(app, store, now, notifications, { authLimit }) {
  app.post('/api/rider/signup', authLimit, async (req, res) => {
    const input = schemas.riderSignup.parse(req.body);
    const [defaultLat, defaultLng] = cityCenters[input.city];
    const passwordHash = await hashPassword(input.password);
    const session = createSession(now());
    const rider = store.createRider({
      ...input,
      lat: input.lat ?? defaultLat,
      lng: input.lng ?? defaultLng,
    }, passwordHash, session);
    sendRiderSession(req, res.status(201), store, session, rider, now);
  });

  app.post('/api/rider/login', authLimit, async (req, res) => {
    const { email, password } = schemas.credentials.parse(req.body);
    const row = store.riderCredentialsFor(email);
    if (!await verifyPassword(password, row?.password_hash)) {
      throw new CommerceError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const session = createSession(now());
    store.addRiderSession(row.id, session);
    sendRiderSession(req, res, store, session, store.authenticateRider(session.hash), now);
  });

  const authenticateRider = requireRider(store);
  app.post('/api/rider/logout', authenticateRider, (req, res) => {
    store.revokeRiderSession(req.riderSessionHash);
    if (riderCookieToken(req)) res.clearCookie(RIDER_COOKIE_NAME, riderCookieOptions(req));
    res.sendStatus(204);
  });

  app.get('/api/rider/me', authenticateRider, (req, res) => res.json({ rider: req.rider }));
  app.patch('/api/rider/location', authenticateRider, (req, res) => {
    res.json({ rider: store.riderUpdateLocation(req.rider, schemas.riderLocation.parse(req.body)) });
  });
  app.get('/api/rider/orders/available', authenticateRider, (req, res) => {
    res.json({ orders: store.riderAvailableOrders(req.rider), rider: req.rider });
  });
  app.get('/api/rider/orders/active', authenticateRider, (req, res) => {
    res.json({ orders: store.riderActiveOrders(req.rider) });
  });
  app.post('/api/rider/orders/:id/accept', authenticateRider, (req, res) => {
    const out = store.riderAcceptOrder(req.rider, schemas.orderId.parse(req.params.id));
    void notifications.notifyOrderStatus(out.customerOrder.userId, out.customerOrder.order).catch(() => {});
    res.json(out.assignment);
  });
  app.post('/api/rider/orders/:id/status', authenticateRider, (req, res) => {
    const out = store.riderAdvanceOrder(req.rider, schemas.orderId.parse(req.params.id), schemas.riderOrderStatus.parse(req.body));
    void notifications.notifyOrderStatus(out.customerOrder.userId, out.customerOrder.order).catch(() => {});
    res.json(out.assignment);
  });
}
