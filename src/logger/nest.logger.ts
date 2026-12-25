import { LoggerService } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { getLogger } from 'log4js';
import { redact } from './redact';
@Injectable()
export class NestLogger implements LoggerService {
  private readonly prefix = 'nest';
  log(message: any, ...optionalParams: any[]) {
    this.sendMessage(message, 'info', optionalParams);
  }
  error(message: any, ...optionalParams: any[]) {
    this.sendMessage(message, 'error', optionalParams);
  }
  warn(message: any, ...optionalParams: any[]) {
    this.sendMessage(message, 'warn', optionalParams);
  }
  debug?(message: any, ...optionalParams: any[]) {
    this.sendMessage(message, 'debug', optionalParams);
  }
  verbose?(message: any, ...optionalParams: any[]) {
    this.sendMessage(message, 'trace', optionalParams);
  }
  private sendMessage(
    message: unknown,
    level: 'info' | 'error' | 'warn' | 'debug' | 'trace',
    optionalParams: unknown[],
  ) {
    getLogger(this.prefix)[level](
      redact(message),
      ...optionalParams.map((arg) => redact(arg)),
    );
  }
}
