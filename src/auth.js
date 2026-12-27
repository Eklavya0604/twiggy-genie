import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const dummyHash = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await deriveKey(password, salt, 64)).toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const [salt, expected] = (storedHash ?? dummyHash).split(':');
  const actual = await deriveKey(password, salt, 64);
  return timingSafeEqual(actual, Buffer.from(expected, 'hex')) && Boolean(storedHash);
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function cookieOptions(req) {
  return { httpOnly: true, secure: req.secure || process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api' };
}

export function sessionCookieToken(req) {
  return /(?:^|;\s*)twiggy_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.get('cookie') ?? '')?.[1];
}

export function browserToken(req) {
  if (req.get('X-Twiggy-Client') !== 'web' || req.get('authorization')) return;
  return sessionCookieToken(req);
}

export function requireBearer(store, { allowAgent = false } = {}) {
  return (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1]
      ?? (!allowAgent && browserToken(req));
    const hash = token && hashToken(token);
    const user = hash && (store.authenticate(hash) ?? (allowAgent && store.authenticateAgent(hash)));
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' });
    }
    if (!allowAgent && browserToken(req) && req.get('X-Twiggy-Account') && req.get('X-Twiggy-Account') !== user.id) {
      return res.status(409).json({ code: 'ACCOUNT_CHANGED', message: 'Your account changed in another tab. Reload to continue.' });
    }
    req.user = user;
    req.sessionHash = hash;
    next();
  };
}

export function createCredential() {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function createSession(now, lifetime = 24 * 60 * 60_000) {
  return { ...createCredential(), expiresAt: now + lifetime };
}
