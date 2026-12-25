import { createHash, randomBytes, scrypt, timingSafeEqual } from 'crypto';
const HASH_FORMAT = /^scrypt\$v1\$([a-f0-9]{32})\$([a-f0-9]{128})$/;

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      64,
      { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export function isPasswordHash(value: string): boolean {
  return typeof value === 'string' && HASH_FORMAT.test(value);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt);
  return `scrypt$v1$${salt}$${key.toString('hex')}`;
}

export async function verifyPassword(
  password: unknown,
  stored: unknown,
  allowLegacy = false,
): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > 1024 ||
    typeof stored !== 'string'
  )
    return false;
  const match = stored.match(HASH_FORMAT);
  if (match) {
    const key = await derive(password, match[1]);
    return timingSafeEqual(key, Buffer.from(match[2], 'hex'));
  }
  // Повреждённый хеш не должен рассматриваться как открытый пароль.
  if (!allowLegacy || stored.startsWith('scrypt$')) return false;
  return timingSafeEqual(
    createHash('sha256').update(password).digest(),
    createHash('sha256').update(stored).digest(),
  );
}
