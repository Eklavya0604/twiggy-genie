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

export function createSession(now, lifetime = 24 * 60 * 60_000) {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token), expiresAt: now + lifetime };
}
