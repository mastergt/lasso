import { BadRequestException } from '@nestjs/common';
import { SwitchTask } from './stream.interface';

export const outcomes: Record<SwitchTask['status'], string> = {
  requested: 'Приоритет сохранён, перезапуск запрошен',
  priority: 'Приоритет сохранён без перезапуска',
  unavailable: 'Пропущено: источник недоступен',
  expired: 'Пропущено: время истекло',
  cancelled: 'Отменено',
  failed: 'Не удалось применить переключение',
  started: 'Перезапуск инициирован. Проверьте статус вещания',
};

export function utcTime(value: unknown): number {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  )
    return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

export function validateTask(task: SwitchTask) {
  if (
    !task ||
    !Number.isFinite(utcTime(task.at)) ||
    (task.status !== undefined &&
      (typeof task.status !== 'string' ||
        !Object.prototype.hasOwnProperty.call(outcomes, task.status))) ||
    (task.finishedAt !== undefined &&
      !Number.isFinite(utcTime(task.finishedAt)))
  ) {
    throw new BadRequestException(
      'Неверное задание переключения: требуется дата и время UTC',
    );
  }
}
