import { BadRequestException } from '@nestjs/common';
import { normalizeStreamNumber } from './stream-number';

describe('Stream number', () => {
  it.each([1, '1', ' 1 ', '001'])('normalizes %p', (value) => {
    expect(normalizeStreamNumber(value)).toBe(1);
  });

  it.each([
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    '',
    ' ',
    '1.5',
    '1x',
    '0x10',
    Number.MAX_SAFE_INTEGER + 1,
    true,
    null,
    undefined,
    [1],
    {},
  ])('rejects %p', (value) => {
    expect(() => normalizeStreamNumber(value)).toThrow(BadRequestException);
  });
});
