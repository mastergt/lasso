import { NestExpressApplication } from '@nestjs/platform-express';
import * as cookieParser from 'cookie-parser';
import { ConfigService } from '../config/config.service';
import { CsrfService } from './csrf.service';
import { allowedOrigins } from './security-settings';

export function configureHttpSecurity(
  app: NestExpressApplication,
  config: ConfigService,
  csrf: CsrfService,
): void {
  if (config.get('trustProxy') === 'true') app.set('trust proxy', 1);
  const origins = allowedOrigins(config);
  if (origins.length > 0)
    app.enableCors({ origin: origins, credentials: true });
  app.use(cookieParser());
  app.use((request, response, next) => {
    // express body parsers устанавливаются Nest до guards; CSRF проверяет guard.
    csrf.issue(request, response);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
}
