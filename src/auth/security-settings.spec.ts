import { Request } from 'express';
import { ConfigService } from '../config/config.service';
import {
  cookieOptions,
  isAllowedOrigin,
  requireSecret,
} from './security-settings';
import { LoginRateLimiter } from './login-rate-limiter';

describe('Security configuration and login limits', () => {
  const config = (values: Record<string, string>) =>
    ({ get: (key: string) => values[key] }) as ConfigService;

  it('requires a nontrivial JWT secret without printing its value', () => {
    expect(() => requireSecret(config({ jwtSecret: 'short' }))).toThrow(
      'jwtSecret must contain at least 32 bytes',
    );
  });

  it('sets Secure cookies for direct TLS or an explicit proxy deployment', () => {
    expect(cookieOptions(config({}), { secure: true } as Request).secure).toBe(
      true,
    );
    expect(
      cookieOptions(config({ cookieSecure: 'true' }), {
        secure: false,
      } as Request).secure,
    ).toBe(true);
  });

  it('defaults to the exact same origin and rejects missing or foreign origins', () => {
    expect(
      isAllowedOrigin('http://host:3000', 'host:3000', false, config({})),
    ).toBe(true);
    expect(
      isAllowedOrigin('https://host:3000', 'host:3000', false, config({})),
    ).toBe(false);
    expect(isAllowedOrigin(undefined, 'host:3000', false, config({}))).toBe(
      false,
    );
    expect(isAllowedOrigin('http://evil', 'host:3000', false, config({}))).toBe(
      false,
    );
  });

  it('does not trust wildcards or paths in the origin allowlist', () => {
    expect(() =>
      isAllowedOrigin(
        'http://host',
        'host',
        false,
        config({ allowedOrigins: '*' }),
      ),
    ).toThrow();
    expect(() =>
      isAllowedOrigin(
        'http://host',
        'host',
        false,
        config({ allowedOrigins: 'http://host/path' }),
      ),
    ).toThrow();
  });

  it('expires rate-limit windows and retains IP limits after successful logins', () => {
    jest.useFakeTimers();
    const limiter = new LoginRateLimiter();
    for (let i = 0; i < 30; i++) {
      limiter.consume('ip', `user-${i}`);
      limiter.success(`user-${i}`);
    }
    expect(() => limiter.consume('ip', 'next')).toThrow();
    jest.advanceTimersByTime(15 * 60 * 1000);
    expect(() => limiter.consume('ip', 'next')).not.toThrow();
  });
});
