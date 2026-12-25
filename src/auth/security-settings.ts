import { CookieOptions, Request } from 'express';
import { ConfigService } from '../config/config.service';

export const SESSION_SECONDS = 8 * 60 * 60;

export function requireSecret(config: ConfigService): string {
  const secret = config.get('jwtSecret');
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    throw new Error('jwtSecret must contain at least 32 bytes');
  }
  return secret;
}

export function cookieOptions(
  config: ConfigService,
  request: Request,
): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.get('cookieSecure') === 'true' || request.secure,
    path: '/',
    maxAge: SESSION_SECONDS * 1000,
  };
}

export function allowedOrigins(config: ConfigService): string[] {
  return (config.get('allowedOrigins') || '')
    .split(',')
    .filter(Boolean)
    .map((s) => {
      const origin = new URL(s.trim());
      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.origin !== s.trim()
      ) {
        throw new Error(
          'allowedOrigins must contain HTTP(S) origins without paths',
        );
      }
      return origin.origin;
    });
}

export function isAllowedOrigin(
  origin: unknown,
  host: string | undefined,
  encrypted: boolean,
  config: ConfigService,
): boolean {
  if (typeof origin !== 'string') return false;
  const configured = allowedOrigins(config);
  if (configured.length > 0) return configured.includes(origin);
  return (
    Boolean(host) && origin === `${encrypted ? 'https' : 'http'}://${host}`
  );
}
