jest.unmock('./logger.service');

import { redact, redactText, SafeLogBuffer } from './redact';
import { LoggerService } from './logger.service';
import { NestLogger } from './nest.logger';
import * as log4js from 'log4js';

describe('Secret-free logs', () => {
  it('redacts nested credentials, JWTs and URL userinfo/path/query', () => {
    const value = {
      users: [{ password: 'plain-password' }],
      token: 'session-token',
      params: ['-headers', 'X-API-Key: parameter-secret'],
      uri: 'https://user:password@host.invalid/path-secret?passphrase=query-secret',
      error: new Error('Authorization: Basic encoded-secret'),
    };
    const result = JSON.stringify(redact(value));
    for (const secret of [
      'plain-password',
      'session-token',
      'path-secret',
      'query-secret',
      'encoded-secret',
      'parameter-secret',
    ]) {
      expect(result).not.toContain(secret);
    }
    expect(value.users[0].password).toBe('plain-password');
    expect(redactText('eyJabc.def.ghi')).toBe('[REDACTED_JWT]');
    expect(
      redactText('[http] GET /path-secret?token=query-secret HTTP/1.1'),
    ).not.toContain('secret');
    expect(redactText('[http] X-Private-Header: header-secret')).not.toContain(
      'header-secret',
    );
  });

  it('buffers split chunks before redacting them and bounds long lines', () => {
    const lines: string[] = [];
    const buffer = new SafeLogBuffer((line) => lines.push(line));
    buffer.write('http://user:sec');
    buffer.write('ret@host/live?token=hidden\n');
    expect(lines[0]).not.toContain('secret');
    expect(lines[0]).not.toContain('hidden');
    buffer.write('x'.repeat(70000));
    buffer.write('tail\n');
    expect(lines[1]).toBe('[Log line omitted: too long]');
  });

  it('sanitizes both application and Nest logger boundaries', () => {
    const sink = jest.fn();
    const getLogger = jest
      .spyOn(log4js, 'getLogger')
      .mockReturnValue({ info: sink } as never);
    const logger: LoggerService = Object.create(LoggerService.prototype);
    logger.info(
      { password: 'application-secret' },
      'http://user:category-secret@host/path',
    );
    new NestLogger().log(new Error('token=nest-secret'));
    expect(JSON.stringify(sink.mock.calls)).not.toContain('application-secret');
    expect(JSON.stringify(sink.mock.calls)).not.toContain('nest-secret');
    expect(JSON.stringify(getLogger.mock.calls)).not.toContain(
      'category-secret',
    );
  });
});
