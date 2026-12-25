import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { configure, shutdown } from 'log4js';
import { ConfigService } from '../config/config.service';

function positive(value: string, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function loggingSettings(config: ConfigService) {
  const directory = config.get('logpathdir') || config.get('logpath') || 'log';
  const stdout = /^(true|1|yes|on)$/i.test(
    (config.get('isLogOut') ?? config.get('logconsole') ?? '').trim(),
  );
  const file = (name: string) => ({
    type: 'file',
    filename: join(directory, name),
    maxLogSize: positive(config.get('logsize'), 10) * 1024 * 1024,
    backups: positive(config.get('logbackups'), 3),
  });
  return {
    directory,
    appenders: {
      app: file('app.log'),
      errorFile: file('errors.log'),
      errors: { type: 'logLevelFilter', level: 'ERROR', appender: 'errorFile' },
      console: { type: 'stdout' },
    },
    categories: {
      default: {
        appenders: stdout ? ['app', 'errors', 'console'] : ['app', 'errors'],
        level: config.get('loglevel') || 'info',
      },
    },
  };
}

@Injectable()
export class LoggerConfig implements OnApplicationShutdown {
  constructor(config: ConfigService) {
    const { directory, ...settings } = loggingSettings(config);
    mkdirSync(directory, { recursive: true });
    configure(settings);
  }
  onApplicationShutdown() {
    return new Promise<void>((resolve) => shutdown(() => resolve()));
  }
}
