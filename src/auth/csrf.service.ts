import { ForbiddenException, Injectable } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { Request, Response } from 'express';
import { ConfigService } from '../config/config.service';
import {
  cookieOptions,
  isAllowedOrigin,
  requireSecret,
} from './security-settings';

@Injectable()
export class CsrfService {
  private readonly secret: string;

  constructor(private readonly config: ConfigService) {
    this.secret = requireSecret(config);
  }

  private signature(nonce: string, session: string): string {
    return createHmac('sha256', this.secret)
      .update(`csrf\0${session}\0${nonce}`)
      .digest('hex');
  }

  public valid(token: unknown, session = ''): token is string {
    if (
      typeof token !== 'string' ||
      !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)
    )
      return false;
    const [nonce, signature] = token.split('.');
    return timingSafeEqual(
      Buffer.from(signature, 'hex'),
      Buffer.from(this.signature(nonce, session), 'hex'),
    );
  }

  public issue(request: Request, response: Response): string {
    const session = request.cookies?.token || '';
    let token = request.cookies?.csrf;
    if (!this.valid(token, session)) {
      const nonce = randomBytes(32).toString('hex');
      token = `${nonce}.${this.signature(nonce, session)}`;
      response.cookie('csrf', token, cookieOptions(this.config, request));
    }
    response.locals.csrfToken = token;
    return token;
  }

  public assert(request: Request): void {
    const origin = request.headers.origin;
    if (
      (origin !== undefined &&
        !isAllowedOrigin(
          origin,
          request.headers.host,
          request.secure,
          this.config,
        )) ||
      (origin === undefined &&
        request.headers['sec-fetch-site'] === 'cross-site')
    ) {
      throw new ForbiddenException('Origin запроса не разрешён');
    }
    const token = request.headers['x-csrf-token'] || request.body?._csrf;
    this.assertPair(token, request.cookies?.csrf, request.cookies?.token || '');
    if (request.body && typeof request.body === 'object')
      delete request.body._csrf;
  }

  public assertPair(provided: unknown, cookie: unknown, session: string): void {
    if (!this.valid(provided, session) || provided !== cookie) {
      throw new ForbiddenException(
        'Недействительный CSRF-токен; обновите страницу',
      );
    }
  }
}
