import { LoggerService } from '../../src/logger/logger.service';

export function loggerStub(): LoggerService {
  return {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
  } as unknown as LoggerService;
}
