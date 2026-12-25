import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';
import { AppModule } from './app.module';
import { NestLogger } from './logger/nest.logger';
import { ConfigService } from './config/config.service';
import { LoggerService } from './logger/logger.service';
import * as hbs from 'hbs';
import { CsrfService } from './auth/csrf.service';
import { configureHttpSecurity } from './auth/http-security';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new NestLogger(),
  });
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  const config: ConfigService = app.get(ConfigService);
  const logger: LoggerService = app.get(LoggerService);
  const port = config.get('port');
  const ip = config.get('ip');
  configureHttpSecurity(app, config, app.get(CsrfService));
  app.useStaticAssets(join(__dirname, '..', 'assets'));
  app.setBaseViewsDir(join(__dirname, '..', 'views'));
  hbs.registerPartials(join(__dirname, '..', 'views/partials'));
  hbs.registerHelper({
    hlp: (echo) => `Echo: ${echo}.`,
    loud: (aString) => aString.toUpperCase(),
    toJSON: (obj) => JSON.stringify(obj),
    option: (value, label, selectedValue) => {
      const selectedProperty =
        value == selectedValue ? 'selected="selected"' : '';
      const escape = (text) =>
        String(text).replace(
          /[&<>"']/g,
          (char) =>
            ({
              '&': '&amp;',
              '<': '&lt;',
              '>': '&gt;',
              '"': '&quot;',
              "'": '&#39;',
            })[char],
        );
      return new hbs.SafeString(
        '<option value="' +
          escape(value) +
          '"' +
          selectedProperty +
          '>' +
          escape(label) +
          '</option>',
      );
    },
  });
  app.setViewEngine('hbs');
  logger.info(`start app at ${ip}:${port}`);
  if (
    /^(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/.test(
      ip,
    )
  ) {
    await app.listen(port, ip);
  } else {
    logger.info(`[MAIN] no ip setted. Listen any address`);
    await app.listen(port);
  }
}
bootstrap();
