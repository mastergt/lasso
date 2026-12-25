import { BadRequestException } from '@nestjs/common';

export function normalizeStreamNumber(value: unknown): number {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !/^\d+$/.test(value.trim()))
  ) {
    throw new BadRequestException(
      'Номер потока должен быть положительным целым числом',
    );
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new BadRequestException(
      'Номер потока должен быть положительным целым числом',
    );
  }
  return number;
}
