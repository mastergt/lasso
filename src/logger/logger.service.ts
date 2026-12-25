import { Injectable } from '@nestjs/common';
import { getLogger } from 'log4js';
import { redact } from './redact';

@Injectable()
export class LoggerService {
  trace(message: unknown, ...args: unknown[]) {
    this.write('trace', message, args);
  }
  debug(message: unknown, ...args: unknown[]) {
    this.write('debug', message, args);
  }
  info(message: unknown, ...args: unknown[]) {
    this.write('info', message, args);
  }
  warn(message: unknown, ...args: unknown[]) {
    this.write('warn', message, args);
  }
  error(message: unknown, ...args: unknown[]) {
    this.write('error', message, args);
  }
  fatal(message: unknown, ...args: unknown[]) {
    this.write('fatal', message, args);
  }

  private write(
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    message: unknown,
    args: unknown[],
  ) {
    getLogger('core')[level](
      redact(message),
      ...args.map((arg) => redact(arg)),
    );
  }
}
