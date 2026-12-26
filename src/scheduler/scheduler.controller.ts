import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Post,
  Render,
} from '@nestjs/common';
import { View } from '../auth/access';
import { StreamsService } from '../streams/streams.service';
import { diagnosticId } from '../streams/input-diagnostics';
import { outcomes, utcTime } from '../streams/switch-time';

@Controller('scheduler')
export class SchedulerController {
  constructor(private readonly streams: StreamsService) {}

  @View()
  @Get()
  @Render('scheduler')
  async page() {
    const now = Date.now();
    const rows = (await this.streams.findAllStreams()).flatMap((s) =>
      (s.inputs ?? []).flatMap((i) => {
        const task = i.scheduled;
        if (!task) return [];
        const time = utcTime(task.at);
        const pending = !task.status;
        const future = time > now;
        return [
          {
            number: s.number,
            name: s.name,
            priority: i.priority,
            id: diagnosticId(s.number, i),
            at: task.at,
            finished: task.finishedAt,
            pending,
            editable: pending && future,
            status: task.status
              ? outcomes[task.status]
              : !Number.isFinite(time)
                ? 'Назначьте дату заново'
                : !future
                  ? 'Ожидание результата'
                  : !i.isActive || i.isBroken
                    ? 'Вход недоступен'
                    : s.isActive
                      ? 'Переключение'
                      : 'Только приоритет',
          },
        ];
      }),
    );
    const pending = rows
      .filter((r) => r.pending)
      .sort((a, b) => a.at.localeCompare(b.at));
    const done = rows
      .filter((r) => !r.pending)
      .sort((a, b) => (b.finished || b.at).localeCompare(a.finished || a.at));
    return { pending, done, core: this.streams.independentCore };
  }

  @Post()
  async change(
    @Body()
    body: {
      number: number;
      id: string;
      at: string;
      action: string;
      time?: string;
    },
  ) {
    if (
      !body ||
      !['cancel', 'move'].includes(body.action) ||
      typeof body.at !== 'string'
    )
      throw new BadRequestException('Неверное задание');
    const stream = await this.streams.findStream(body.number);
    const input = stream?.inputs.find(
      (i) => diagnosticId(stream.number, i) === body.id,
    );
    if (!input) throw new ConflictException('Вход изменён. Обновите список.');
    const cancel = body.action === 'cancel';
    await this.streams.scheduleSwitch(
      stream.number,
      input.uri,
      cancel ? body.at : body.time,
      cancel,
      body.at,
    );
    return { saved: true };
  }
}
